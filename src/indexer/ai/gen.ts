import { generateText, Output } from "ai";
import { basename, extname } from "node:path";
import { z } from "zod";
import type {
    CardInput,
    LlmConfig,
    SummaryCandidate,
    SummaryOptions,
    TreeReviewDecision,
    TreeReviewOptions,
    TreeReviewResult,
} from "@/types/ai";
import { cardSchema, type Card, type SectionNode } from "@/types/docs";
import { mapWithConcurrency } from "@/utils/async";
import { sanitizeForDb, truncate } from "@/utils/text";
import { applyTreeReview } from "../structure";
import {
    createModel,
    describeLlmError,
    isRetryableLlmError,
    LlmEnrichmentError,
} from "./model";

export { LlmEnrichmentError } from "./model";

const CARD_INSTRUCTIONS = `You create catalog cards for documents in a knowledge base.
Use the document's own language. Respond with a single JSON object and nothing else, using exactly this shape:
{
  "name": "concise, descriptive title of at most 8 words",
  "summary": "plain-text summary of 2 to 4 sentences describing what the document covers",
  "keywords": ["5 to 10 short keywords and aliases, without duplicates"],
  "language": "ISO 639-1 two-letter code of the document's main language, e.g. es, en, fr"
}
Only use facts supported by the supplied content.`;

const SUMMARY_INSTRUCTIONS = `You summarize sections of a document for a navigation index.
Use the document's language. For every nodeId in the input, write a concise plain-text summary of 1 to 2 sentences (at most 35 words) saying what the section covers.
Do not use markdown, bullets or line breaks. Do not invent information.
Respond with a single JSON object and nothing else, using exactly this shape:
{
  "summaries": [
    { "nodeId": "the exact nodeId from the input", "summary": "concise plain-text summary of the section" }
  ]
}
Return one entry for every nodeId and no others.`;

const summariesOutputSchema = z.object({
    summaries: z.array(
        z.object({
            nodeId: z.string().describe("The exact nodeId from the input"),
            summary: z.string().describe("Concise plain-text summary of the section"),
        }),
    ),
});

const TREE_REVIEW_INSTRUCTIONS = `You review the heading outline of a document for a navigation index.
The outline comes from automatic conversion and may contain mistakes, regardless of document type or language:
- false headings: body sentences, articles/clauses that are not section titles, list items, page headers/footers, page numbers, table headers, or footnotes that were wrongly marked as headings;
- split titles: a heading whose title was broken across consecutive heading nodes;
- wrong levels: all headings at the same level or levels that do not reflect the logical hierarchy.

For every nodeId in the input return exactly one decision:
- "heading": it is a real section heading; include "level" 1-6 reflecting its logical hierarchy (1 = document title or top-level chapter, 2 = main section, 3 = subsection, ...).
- "merge_previous": it is a continuation/fragment of the previous heading's title; it will be merged into that heading.
- "body": it is not a heading; it will become body text of the previous section.

Guidance:
- Be conservative: keep genuine headings even if they are short or unusual, and avoid inventing a hierarchy the document does not have.
- Use the title and its body preview to decide; full sentences, punctuation like "." or ":" at the end, pagination, and repeated boilerplate are strong signs of false headings.
- Preserve the original wording; do not translate or rewrite titles.
Respond with a single JSON object and nothing else, using exactly this shape:
{
  "decisions": [
    { "nodeId": "the exact nodeId from the input", "action": "heading", "level": 2 }
  ]
}`;

const treeReviewOutputSchema = z.object({
    decisions: z.array(
        z.object({
            nodeId: z.string().describe("The exact nodeId from the input"),
            action: z.enum(["heading", "merge_previous", "body"]).describe("How to treat this candidate"),
            level: z.number().int().min(1).max(6).optional().describe("Heading level 1-6 for action heading"),
        }),
    ),
});

function headingLevelOf(structure: string): number | null {
    const match = /^h([1-6])$/.exec(structure);
    return match ? Number(match[1]) : null;
}

function collectReviewCandidates(
    sections: SectionNode[],
): Array<{ node: SectionNode; level: number }> {
    const result: Array<{ node: SectionNode; level: number }> = [];
    const visit = (nodes: SectionNode[]) => {
        for (const node of nodes) {
            const level = headingLevelOf(node.structure);
            if (level !== null) {
                result.push({ node, level });
                visit(node.children);
            } else if (node.structure === "preamble" || node.structure === "document" || node.structure === "chunk") {
                visit(node.children);
            } else {
                result.push({ node, level: 1 });
                visit(node.children);
            }
        }
    };
    visit(sections);
    return result;
}

function stripWhitespace(value: string): string {
    return value.replace(/\s+/g, "");
}

function collectOriginalContent(sections: SectionNode[]): Array<{ title: string; text: string }> {
    const result: Array<{ title: string; text: string }> = [];
    const visit = (nodes: SectionNode[]) => {
        for (const node of nodes) {
            result.push({
                title: stripWhitespace(node.title),
                text: stripWhitespace(node.text ?? ""),
            });
            visit(node.children);
        }
    };
    visit(sections);
    return result;
}

function validateReviewedTree(original: SectionNode[], reviewed: SectionNode[]): boolean {
    if (original.length > 0 && reviewed.length === 0) {
        return false;
    }
    const allContent: string[] = [];
    let invalidNode = false;
    const visit = (nodes: SectionNode[]) => {
        for (const node of nodes) {
            if (!node.title.trim()) {
                invalidNode = true;
                return;
            }
            allContent.push(node.title, node.text ?? "");
            visit(node.children);
            if (invalidNode) {
                return;
            }
        }
    };
    visit(reviewed);
    if (invalidNode) {
        return false;
    }
    const combined = stripWhitespace(allContent.join(" "));
    for (const item of collectOriginalContent(original)) {
        if (item.title && !combined.includes(item.title)) {
            return false;
        }
        if (item.text && !combined.includes(item.text)) {
            return false;
        }
    }
    return true;
}

/**
 * Optional LLM review of the generated heading outline. It corrects wrong
 * levels, merges split titles and demotes false headings. This pass is
 * best-effort: on any LLM failure, invalid output or validation failure the
 * original tree is returned unchanged with `reviewed: false` and a reason.
 */
export async function reviewDocumentTree(
    sections: SectionNode[],
    config: LlmConfig,
    options: TreeReviewOptions = {},
): Promise<TreeReviewResult> {
    const candidates = collectReviewCandidates(sections);
    if (candidates.length === 0) {
        return { sections, reviewed: false, reason: "no heading candidates" };
    }
    const maxNodes = options.maxNodes ?? 200;
    if (candidates.length > maxNodes) {
        return {
            sections,
            reviewed: false,
            reason: `too many headings (${candidates.length} > ${maxNodes})`,
        };
    }
    const maxInputChars = options.maxInputChars ?? 30000;

    const buildPrompt = (previewChars: number): string => {
        const items = candidates.map(({ node, level }) => {
            const body = sanitizeForDb(node.text ?? "").replace(/\s+/g, " ").trim();
            return {
                nodeId: node.nodeId,
                currentLevel: level,
                title: truncate(sanitizeLine(node.title), 200),
                hasBody: body.length > 0,
                hasChildren: node.children.length > 0,
                bodyPreview: body ? truncate(body, previewChars) : "",
            };
        });
        return [
            `Document title: ${sanitizeLine(options.fallbackTitle ?? "") || "(unknown)"}`,
            "Review these heading candidates and return one decision per nodeId.",
            `Heading candidates (JSON):\n${JSON.stringify(items)}`,
        ].join("\n\n");
    };

    let previewChars = 320;
    let prompt = buildPrompt(previewChars);
    while (prompt.length > maxInputChars && previewChars > 60) {
        previewChars = Math.floor(previewChars / 2);
        prompt = buildPrompt(previewChars);
    }
    if (prompt.length > maxInputChars) {
        return { sections, reviewed: false, reason: `review input too large (${prompt.length} chars)` };
    }

    let output: z.infer<typeof treeReviewOutputSchema> | undefined;
    try {
        const model = createModel(config);
        ({ output } = await generateText({
            model,
            instructions: TREE_REVIEW_INSTRUCTIONS,
            output: Output.object({ schema: treeReviewOutputSchema }),
            prompt,
        }));
    } catch (error) {
        return { sections, reviewed: false, reason: `LLM review failed: ${describeLlmError(error)}` };
    }

    const known = new Map(candidates.map(({ node, level }) => [node.nodeId, level]));
    const decisions: TreeReviewDecision[] = [];
    const seen = new Set<string>();
    for (const item of output?.decisions ?? []) {
        if (!known.has(item.nodeId) || seen.has(item.nodeId)) {
            continue;
        }
        if (item.action === "heading") {
            if (
                typeof item.level !== "number" ||
                !Number.isInteger(item.level) ||
                item.level < 1 ||
                item.level > 6
            ) {
                continue;
            }
            decisions.push({ nodeId: item.nodeId, action: "heading", level: item.level });
            seen.add(item.nodeId);
        } else if (item.action === "merge_previous" || item.action === "body") {
            decisions.push({ nodeId: item.nodeId, action: item.action });
            seen.add(item.nodeId);
        }
    }
    if (decisions.length === 0) {
        return { sections, reviewed: false, reason: "LLM returned no usable decisions" };
    }

    const reviewed = applyTreeReview(sections, decisions);
    if (!validateReviewedTree(sections, reviewed)) {
        return { sections, reviewed: false, reason: "reviewed tree failed validation" };
    }
    return { sections: reviewed, reviewed: true };
}

function sanitizeLine(value: unknown): string {
    return typeof value === "string" ? sanitizeForDb(value).replace(/\s+/g, " ").trim() : "";
}

function sanitizeSummary(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }
    return sanitizeForDb(value)
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.replace(/[ \t]+/g, " ").trim())
        .filter(Boolean)
        .join("\n")
        .slice(0, 2000)
        .trim();
}

const LANGUAGE_ALIASES: Record<string, string> = {
    afr: "af",
    alb: "sq",
    amh: "am",
    ara: "ar",
    arm: "hy",
    aze: "az",
    baq: "eu",
    bel: "be",
    ben: "bn",
    bod: "bo",
    bos: "bs",
    bul: "bg",
    bur: "my",
    cat: "ca",
    ces: "cs",
    chi: "zh",
    cym: "cy",
    cze: "cs",
    dan: "da",
    deu: "de",
    dut: "nl",
    ell: "el",
    eng: "en",
    est: "et",
    eus: "eu",
    fas: "fa",
    fin: "fi",
    fra: "fr",
    fre: "fr",
    geo: "ka",
    ger: "de",
    gle: "ga",
    glg: "gl",
    gre: "el",
    guj: "gu",
    hau: "ha",
    heb: "he",
    hin: "hi",
    hrv: "hr",
    hun: "hu",
    hye: "hy",
    ice: "is",
    ibo: "ig",
    ind: "id",
    isl: "is",
    ita: "it",
    jpn: "ja",
    kan: "kn",
    kat: "ka",
    kaz: "kk",
    khm: "km",
    kor: "ko",
    lao: "lo",
    lat: "la",
    lav: "lv",
    lit: "lt",
    mac: "mk",
    mal: "ml",
    mar: "mr",
    may: "ms",
    mkd: "mk",
    mlg: "mg",
    mlt: "mt",
    mon: "mn",
    msa: "ms",
    mya: "my",
    nep: "ne",
    nld: "nl",
    nno: "nn",
    nob: "nb",
    nor: "no",
    ori: "or",
    pan: "pa",
    pes: "fa",
    pol: "pl",
    por: "pt",
    ron: "ro",
    rum: "ro",
    rus: "ru",
    sin: "si",
    slk: "sk",
    slo: "sk",
    slv: "sl",
    som: "so",
    spa: "es",
    sqi: "sq",
    srp: "sr",
    swa: "sw",
    swe: "sv",
    tam: "ta",
    tel: "te",
    tgl: "tl",
    tha: "th",
    tib: "bo",
    tur: "tr",
    ukr: "uk",
    urd: "ur",
    uzb: "uz",
    vie: "vi",
    wel: "cy",
    xho: "xh",
    yid: "yi",
    yor: "yo",
    zho: "zh",
    zul: "zu",
};

/** Normalizes a language tag to a lowercase ISO 639-1 code (fallback "und"). */
export function normalizeLanguage(value: unknown): string {
    const raw = sanitizeLine(value).toLowerCase().replace(/_/g, "-");
    const primary = raw.split("-")[0]?.trim() ?? "";
    if (/^[a-z]{2}$/.test(primary)) {
        return primary;
    }
    return LANGUAGE_ALIASES[primary] ?? "und";
}

export function titleFromFilename(filename: string): string {
    const base = basename(filename, extname(filename));
    const title = sanitizeLine(base.replace(/[_-]+/g, " "));
    return title ? title.charAt(0).toUpperCase() + title.slice(1) : "Untitled";
}

function collectOutline(sections: SectionNode[], limit = 40): string[] {
    const lines: string[] = [];
    const visit = (nodes: SectionNode[], depth: number) => {
        for (const node of nodes) {
            if (lines.length >= limit) {
                return;
            }
            // Synthetic size chunks are not real document structure.
            if (node.structure === "chunk") {
                visit(node.children, depth);
                continue;
            }
            lines.push(`${"  ".repeat(depth)}- ${node.title}`);
            visit(node.children, depth + 1);
            if (lines.length >= limit) {
                return;
            }
        }
    };
    visit(sections, 0);
    return lines;
}

function normalizeCard(card: Card): Card {
    const name = sanitizeLine(card.name).slice(0, 200);
    const summary = sanitizeSummary(card.summary);
    if (!name || !summary) {
        throw new LlmEnrichmentError("LLM returned a card without a name or summary");
    }
    const keywords: string[] = [];
    const seen = new Set<string>();
    for (const raw of card.keywords ?? []) {
        const keyword = sanitizeLine(raw).slice(0, 80);
        const key = keyword.toLowerCase();
        if (!keyword || seen.has(key)) {
            continue;
        }
        seen.add(key);
        keywords.push(keyword);
        if (keywords.length >= 20) {
            break;
        }
    }
    if (keywords.length === 0) {
        throw new LlmEnrichmentError("LLM returned a card without keywords");
    }
    return { name, summary, keywords, language: normalizeLanguage(card.language) };
}

export async function generateDocumentCard(input: CardInput, config: LlmConfig): Promise<Card> {
    const model = createModel(config);
    const outline = collectOutline(input.sections);
    const excerpt = input.markdown.trim().slice(0, 6000);
    const prompt = [
        `File name: ${input.originalName}`,
        `Detected title: ${input.fallbackTitle}`,
        outline.length > 0 ? `Section outline:\n${outline.join("\n")}` : "Section outline: (none)",
        `Document excerpt:\n${excerpt}`,
    ].join("\n\n");

    try {
        const { output } = await generateText({
            model,
            instructions: CARD_INSTRUCTIONS,
            output: Output.object({ schema: cardSchema }),
            prompt,
        });
        if (!output) {
            throw new LlmEnrichmentError("LLM returned an empty document card");
        }
        return normalizeCard(output);
    } catch (error) {
        if (error instanceof LlmEnrichmentError) {
            throw error;
        }
        throw new LlmEnrichmentError(`Document card generation failed: ${describeLlmError(error)}`, {
            retryable: isRetryableLlmError(error),
            cause: error,
        });
    }
}

function hasHeadingNodes(nodes: SectionNode[]): boolean {
    for (const node of nodes) {
        if (/^h[1-6]$/.test(node.structure) || hasHeadingNodes(node.children)) {
            return true;
        }
    }
    return false;
}

function sectionCandidateText(node: SectionNode): string | null {
    const own = node.text?.trim();
    if (own) {
        return own;
    }
    // A large section body was split into synthetic chunk children; summarize
    // the section from those chunks so the outline still describes it.
    const chunkTexts = node.children
        .filter((child) => child.structure === "chunk" && child.text?.trim())
        .map((child) => child.text!.trim());
    if (chunkTexts.length > 0) {
        return chunkTexts.join("\n\n");
    }
    return null;
}

function collectSummaryCandidates(
    sections: SectionNode[],
    maxTextChars: number,
    summarizeChunks: boolean,
): SummaryCandidate[] {
    const candidates: SummaryCandidate[] = [];
    const visit = (nodes: SectionNode[]) => {
        for (const node of nodes) {
            const isSyntheticChunk = node.structure === "chunk";
            if (!isSyntheticChunk || summarizeChunks) {
                const text = sectionCandidateText(node);
                if (text) {
                    candidates.push({
                        nodeId: node.nodeId,
                        title: node.title,
                        text: text.length > maxTextChars ? `${text.slice(0, maxTextChars)}...` : text,
                    });
                }
            }
            visit(node.children);
        }
    };
    visit(sections);
    return candidates;
}

function makeBatches(nodes: SummaryCandidate[], maxChars: number, maxNodes: number): SummaryCandidate[][] {
    const batches: SummaryCandidate[][] = [];
    let current: SummaryCandidate[] = [];
    let currentChars = 0;
    const flush = () => {
        if (current.length > 0) {
            batches.push(current);
            current = [];
            currentChars = 0;
        }
    };
    for (const node of nodes) {
        const chars = node.title.length + node.text.length;
        if (current.length > 0 && (current.length >= maxNodes || currentChars + chars > maxChars)) {
            flush();
        }
        current.push(node);
        currentChars += chars;
    }
    flush();
    return batches;
}

/**
 * Generates short summaries for every node that has its own text (or whose
 * body was split into synthetic chunks). Synthetic chunks themselves are only
 * summarized for documents without real headings. Every candidate must receive
 * a summary; any failure rejects so the job can be retried instead of
 * publishing an incomplete index.
 */
export async function generateNodeSummaries(
    sections: SectionNode[],
    config: LlmConfig,
    options: SummaryOptions = {},
): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const summarizeChunks = !hasHeadingNodes(sections);
    const candidates = collectSummaryCandidates(
        sections,
        options.maxTextCharsPerNode ?? 4000,
        summarizeChunks,
    );
    if (candidates.length === 0) {
        return result;
    }

    const model = createModel(config);
    const batches = makeBatches(candidates, options.maxCharsPerBatch ?? 12000, options.maxNodesPerBatch ?? 8);
    const limit = Math.max(1, Math.min(options.concurrency ?? 3, batches.length));

    await mapWithConcurrency(batches, limit, async (batch) => {
        let output: z.infer<typeof summariesOutputSchema> | undefined;
        try {
            ({ output } = await generateText({
                model,
                instructions: SUMMARY_INSTRUCTIONS,
                output: Output.object({ schema: summariesOutputSchema }),
                prompt: `Sections to summarize (JSON):\n${JSON.stringify(batch)}`,
            }));
        } catch (error) {
            throw new LlmEnrichmentError(`Node summary batch failed: ${describeLlmError(error)}`, {
                retryable: isRetryableLlmError(error),
                cause: error,
            });
        }
        const allowed = new Map(batch.map((node) => [node.nodeId, node]));
        for (const item of output?.summaries ?? []) {
            if (!allowed.has(item.nodeId)) {
                continue;
            }
            const summary = sanitizeLine(item.summary).slice(0, 1000);
            if (summary) {
                result.set(item.nodeId, summary);
            }
        }
    });

    const missing = candidates.filter((node) => !result.has(node.nodeId));
    if (missing.length > 0) {
        const sample = missing
            .slice(0, 10)
            .map((node) => node.nodeId)
            .join(", ");
        throw new LlmEnrichmentError(
            `LLM omitted summaries for ${missing.length} node(s): ${sample}${missing.length > 10 ? ", ..." : ""}`,
        );
    }

    return result;
}
