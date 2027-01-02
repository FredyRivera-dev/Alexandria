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
import { applyTreeReview, containsOrderedListMarker, leadingOrderedListNumber } from "../structure";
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
- split titles: a heading whose title was broken across consecutive heading nodes.

For every nodeId in the input return exactly one decision:
- "heading": it is a real section heading.
- "merge_previous": it is a continuation/fragment of the previous heading's title; it will be merged into that heading.
- "body": it is not a heading; it will become body text of the previous section.

Guidance:
- Be conservative: keep genuine headings even if they are short or unusual, including genuine section labels that have no body text.
- Upper-case or bold formatting alone does not make a label a heading.
- Use the title and its body preview together. Full sentences, trailing punctuation such as "." or ":", pagination, and repeated boilerplate are strong signs of false headings.
- A candidate whose body starts a numbered/bulleted list item that continues the preceding section's list (item N follows item N-1) is body text, not a section heading. The candidate field "continuesListFrom" marks this pattern.
- A short label followed by a list, or a title ending in label punctuation / a trailing parenthetical number whose body is list or explanatory text, is usually body text unless it clearly introduces child headings.
- Only decide whether each candidate is a heading, a merge fragment or body text. Heading levels are assigned later in a separate pass over the whole outline.
- Preserve the original wording; do not translate or rewrite titles.
Respond with a single JSON object and nothing else, using exactly this shape:
{
  "decisions": [
    { "nodeId": "the exact nodeId from the input", "action": "heading" }
  ]
}`;

const treeReviewOutputSchema = z.object({
    decisions: z.array(
        z.object({
            nodeId: z.string().describe("The exact nodeId from the input"),
            action: z.enum(["heading", "merge_previous", "body"]).describe("How to treat this candidate"),
        }),
    ),
});

const TREE_LEVELING_INSTRUCTIONS = `You assign logical heading levels to the final heading outline of a document for a navigation index.
The outline is ordered and already filtered to real headings. Titles come from automatic conversion; do not rewrite or translate them.
Assign every nodeId a level from 1 to 6 so the complete outline forms a coherent hierarchy:
- 1 = document title or top-level chapter/root section;
- 2 = main section;
- 3 = subsection, and so on.

Guidance:
- Use the whole outline, not just neighboring lines, so repeated sections stay at consistent depths and related headings share the same parents.
- Avoid level jumps larger than one and avoid arbitrary resets to level 1 deeper in the document unless the document genuinely starts a new top-level section.
- When the outline is split into windows, the open hierarchy before the current window is context only; continue from that hierarchy instead of restarting it.
- Return exactly one level for every nodeId in the current window and no others.
Respond with a single JSON object and nothing else, using exactly this shape:
{
  "levels": [
    { "nodeId": "the exact nodeId from the input", "level": 2 }
  ]
}`;

const treeLevelingOutputSchema = z.object({
    levels: z.array(
        z.object({
            nodeId: z.string().describe("The exact nodeId from the input"),
            level: z.number().int().min(1).max(6).describe("Logical heading level 1-6"),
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

type ReviewCandidate = { node: SectionNode; level: number };

type ReviewHint = {
    bodyStartsListNumber: number;
    continuesListFrom?: number;
    titleEndsWithLabelPunctuation: boolean;
    titleHasTrailingNumber: boolean;
};

const TREE_REVIEW_DEFAULT_MAX_NODES_PER_BATCH = 60;
const TREE_REVIEW_DEFAULT_MAX_INPUT_CHARS = 30000;
const TREE_REVIEW_DEFAULT_CONCURRENCY = 3;
const TREE_REVIEW_MAX_PREVIEW_CHARS = 320;
const TREE_REVIEW_MIN_PREVIEW_CHARS = 60;

function collectReviewHints(candidates: ReviewCandidate[]): Map<string, ReviewHint> {
    const hints = new Map<string, ReviewHint>();
    let previousText: string | null = null;
    for (const { node } of candidates) {
        const bodyStartsListNumber = leadingOrderedListNumber(node.text);
        if (bodyStartsListNumber !== null) {
            const title = node.title.trim();
            const hint: ReviewHint = {
                bodyStartsListNumber,
                titleEndsWithLabelPunctuation: /[.!?;:,]$/.test(title),
                titleHasTrailingNumber: /\(\s*\d+\s*\)\s*$/.test(title),
            };
            if (
                bodyStartsListNumber > 1 &&
                containsOrderedListMarker(previousText, bodyStartsListNumber - 1)
            ) {
                hint.continuesListFrom = bodyStartsListNumber - 1;
            }
            hints.set(node.nodeId, hint);
        }
        previousText = node.text;
    }
    return hints;
}

function shouldForceBody(node: SectionNode, hint: ReviewHint | undefined): boolean {
    if (!hint || node.children.length > 0) {
        return false;
    }
    return (
        hint.continuesListFrom !== undefined ||
        hint.titleEndsWithLabelPunctuation ||
        hint.titleHasTrailingNumber
    );
}

function reviewCandidateItem(candidate: ReviewCandidate, previewChars: number, hint?: ReviewHint) {
    const { node, level } = candidate;
    const body = sanitizeForDb(node.text ?? "").replace(/\s+/g, " ").trim();
    return {
        nodeId: node.nodeId,
        currentLevel: level,
        title: truncate(sanitizeLine(node.title), 200),
        hasBody: body.length > 0,
        hasChildren: node.children.length > 0,
        bodyPreview: body ? truncate(body, previewChars) : "",
        ...(hint ? { bodyStartsListNumber: hint.bodyStartsListNumber } : {}),
        ...(hint?.continuesListFrom !== undefined
            ? { continuesListFrom: hint.continuesListFrom }
            : {}),
    };
}

function buildReviewPrompt(
    batch: ReviewCandidate[],
    previous: ReviewCandidate | null,
    fallbackTitle: string,
    previewChars: number,
    hints: Map<string, ReviewHint>,
): string {
    const items = batch.map((candidate) =>
        reviewCandidateItem(candidate, previewChars, hints.get(candidate.node.nodeId)),
    );
    const parts = [
        `Document title: ${sanitizeLine(fallbackTitle) || "(unknown)"}`,
        "Review these heading candidates and return one decision per nodeId.",
    ];
    if (previous) {
        parts.push(
            `Preceding heading (context only, do not return a decision for it):\n` +
                JSON.stringify(reviewCandidateItem(previous, 160)),
        );
    }
    parts.push(`Heading candidates (JSON):\n${JSON.stringify(items)}`);
    return parts.join("\n\n");
}

function splitReviewBatches(
    candidates: ReviewCandidate[],
    maxNodesPerBatch: number,
    maxInputChars: number,
): ReviewCandidate[][] {
    const batches: ReviewCandidate[][] = [];
    let current: ReviewCandidate[] = [];
    let currentChars = 0;
    // Reserve room for the document title, previous-heading context and labels.
    const budget = Math.max(2000, Math.floor((maxInputChars - 4000) * 0.9));
    const itemChars = (candidate: ReviewCandidate) =>
        Math.min(sanitizeLine(candidate.node.title).length, 200) + TREE_REVIEW_MAX_PREVIEW_CHARS + 300;

    for (const candidate of candidates) {
        const size = itemChars(candidate);
        if (current.length > 0 && (current.length >= maxNodesPerBatch || currentChars + size > budget)) {
            batches.push(current);
            current = [];
            currentChars = 0;
        }
        current.push(candidate);
        currentChars += size;
    }
    if (current.length > 0) {
        batches.push(current);
    }
    return batches;
}

function collectHeadingCandidates(sections: SectionNode[]): ReviewCandidate[] {
    const result: ReviewCandidate[] = [];
    const visit = (nodes: SectionNode[]) => {
        for (const node of nodes) {
            const level = headingLevelOf(node.structure);
            if (level !== null) {
                result.push({ node, level });
                visit(node.children);
            } else if (node.structure === "preamble" || node.structure === "document" || node.structure === "chunk") {
                // Preserved as-is by applyTreeReview; their children are not re-leveled.
            } else {
                result.push({ node, level: 1 });
                visit(node.children);
            }
        }
    };
    visit(sections);
    return result;
}

function levelingLine(candidate: ReviewCandidate): string {
    const title = truncate(sanitizeLine(candidate.node.title), 200);
    return `${candidate.node.nodeId}\t${candidate.level}\t${title}`;
}

function buildLevelingPrompt(
    window: ReviewCandidate[],
    stack: Array<{ level: number; title: string }>,
    fallbackTitle: string,
): string {
    const parts = [
        `Document title: ${sanitizeLine(fallbackTitle) || "(unknown)"}`,
        "Assign logical heading levels (1-6) for every nodeId in this outline window.",
    ];
    if (stack.length > 0) {
        parts.push(
            `Open hierarchy before this window (context only, do not return levels for it):\n` +
                stack.map((entry) => `h${entry.level} ${entry.title}`).join("\n"),
        );
    }
    const lines = window.map((candidate) => levelingLine(candidate));
    parts.push(`Heading outline (tab-separated: nodeId, currentLevel, title):\n${lines.join("\n")}`);
    return parts.join("\n\n");
}

function splitLevelingWindows(
    candidates: ReviewCandidate[],
    maxInputChars: number,
): ReviewCandidate[][] {
    const windows: ReviewCandidate[][] = [];
    let current: ReviewCandidate[] = [];
    let currentChars = 0;
    // Reserve room for the document title, instructions, open-hierarchy context and labels.
    const budget = Math.max(500, Math.floor((maxInputChars - 2500) * 0.95));

    for (const candidate of candidates) {
        const size = levelingLine(candidate).length + 1;
        if (current.length > 0 && currentChars + size > budget) {
            windows.push(current);
            current = [];
            currentChars = 0;
        }
        current.push(candidate);
        currentChars += size;
    }
    if (current.length > 0) {
        windows.push(current);
    }
    return windows;
}

function normalizeTitleForMatch(value: string): string {
    return value
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function titlesMatchDocument(headingTitle: string, fallbackTitle: string): boolean {
    const heading = normalizeTitleForMatch(headingTitle);
    const fallback = normalizeTitleForMatch(fallbackTitle);
    if (!heading || !fallback) {
        return false;
    }
    if (heading === fallback || heading.includes(fallback) || fallback.includes(heading)) {
        return true;
    }
    const headingTokens = [...new Set(heading.split(" ").filter((token) => token.length > 2))];
    const fallbackTokens = new Set(fallback.split(" ").filter((token) => token.length > 2));
    if (headingTokens.length < 2 || fallbackTokens.size === 0) {
        return false;
    }
    return headingTokens.every((token) => fallbackTokens.has(token));
}

function normalizeHeadingLevels(
    candidates: ReviewCandidate[],
    assigned: Map<string, number>,
    fallbackTitle: string,
): number[] {
    const raw = candidates.map(({ node, level }) => {
        const value = assigned.get(node.nodeId) ?? level;
        return Math.min(6, Math.max(1, Math.round(value)));
    });
    if (raw.length === 0) {
        return [];
    }

    // Keep the outline rooted at level 1 if the model left the whole outline indented.
    const minLevel = Math.min(...raw);
    let levels = raw.map((level) => Math.max(1, level - (minLevel - 1)));

    const enforceNoJumps = (input: number[]): number[] => {
        const output = [...input];
        for (let index = 1; index < output.length; index++) {
            output[index] = Math.min(output[index]!, output[index - 1]! + 1);
        }
        return output;
    };
    levels = enforceNoJumps(levels);

    // If the document title is the first heading, later top-level resets are
    // almost always an artifact of reviewing parts of the outline separately.
    if (candidates.length > 1 && titlesMatchDocument(candidates[0]!.node.title, fallbackTitle)) {
        let sawExtraRoot = false;
        const adjusted = levels.map((level, index) => {
            if (index === 0) {
                return 1;
            }
            if (level === 1) {
                sawExtraRoot = true;
            }
            return sawExtraRoot ? Math.min(6, level + 1) : level;
        });
        levels = enforceNoJumps(adjusted);
    }
    return levels;
}

/**
 * Optional LLM review of the generated heading outline. It runs in two generic
 * phases:
 * 1. classify candidates locally in batches (heading / merge_previous / body);
 * 2. assign levels to the filtered outline in a global pass, using sequential
 *    windows that carry the open hierarchy when the outline is too large.
 *
 * The resulting levels are normalized deterministically before rebuilding the
 * tree. This pass is best-effort: on any LLM failure, invalid output or
 * validation failure the original tree is returned unchanged with
 * `reviewed: false` and a reason.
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
    const maxNodesPerBatch = Math.max(
        1,
        options.maxNodesPerBatch ?? TREE_REVIEW_DEFAULT_MAX_NODES_PER_BATCH,
    );
    const maxInputChars = Math.max(2000, options.maxInputChars ?? TREE_REVIEW_DEFAULT_MAX_INPUT_CHARS);
    const batches = splitReviewBatches(candidates, maxNodesPerBatch, maxInputChars);
    const hints = collectReviewHints(candidates);
    const fallbackTitle = options.fallbackTitle ?? "";
    const model = createModel(config);

    // Phase 1: classify candidates in independent local batches (actions only).
    type BatchOutcome =
        | { kind: "ok"; decisions: z.infer<typeof treeReviewOutputSchema>["decisions"] }
        | { kind: "tooLarge"; length: number }
        | { kind: "error"; message: string };

    const outcomes: Array<BatchOutcome | undefined> = new Array(batches.length);
    const jobs = batches.map((batch, index) => ({
        batch,
        index,
        previous: index > 0 ? (batches[index - 1]!.at(-1) ?? null) : null,
    }));
    const limit = Math.max(
        1,
        Math.min(options.concurrency ?? TREE_REVIEW_DEFAULT_CONCURRENCY, jobs.length),
    );

    await mapWithConcurrency(jobs, limit, async ({ batch, index, previous }) => {
        let previewChars = TREE_REVIEW_MAX_PREVIEW_CHARS;
        let prompt = buildReviewPrompt(batch, previous, fallbackTitle, previewChars, hints);
        while (prompt.length > maxInputChars && previewChars > TREE_REVIEW_MIN_PREVIEW_CHARS) {
            previewChars = Math.max(
                TREE_REVIEW_MIN_PREVIEW_CHARS,
                Math.floor(previewChars / 2),
            );
            prompt = buildReviewPrompt(batch, previous, fallbackTitle, previewChars, hints);
        }
        if (prompt.length > maxInputChars) {
            outcomes[index] = { kind: "tooLarge", length: prompt.length };
            return;
        }
        try {
            const { output } = await generateText({
                model,
                instructions: TREE_REVIEW_INSTRUCTIONS,
                output: Output.object({ schema: treeReviewOutputSchema }),
                prompt,
            });
            outcomes[index] = { kind: "ok", decisions: output?.decisions ?? [] };
        } catch (error) {
            outcomes[index] = { kind: "error", message: describeLlmError(error) };
        }
    });

    const rawDecisions: z.infer<typeof treeReviewOutputSchema>["decisions"] = [];
    for (const outcome of outcomes) {
        if (!outcome) {
            return { sections, reviewed: false, reason: "LLM review failed: missing batch result" };
        }
        if (outcome.kind === "tooLarge") {
            return {
                sections,
                reviewed: false,
                reason: `review input too large (${outcome.length} chars)`,
            };
        }
        if (outcome.kind === "error") {
            return { sections, reviewed: false, reason: `LLM review failed: ${outcome.message}` };
        }
        rawDecisions.push(...outcome.decisions);
    }

    const known = new Set(candidates.map(({ node }) => node.nodeId));
    const decisionsByNode = new Map<string, TreeReviewDecision>();
    for (const item of rawDecisions) {
        if (!known.has(item.nodeId) || decisionsByNode.has(item.nodeId)) {
            continue;
        }
        if (item.action === "heading" || item.action === "merge_previous" || item.action === "body") {
            decisionsByNode.set(item.nodeId, { nodeId: item.nodeId, action: item.action });
        }
    }

    // Deterministic high-confidence override: labels whose body starts a
    // numbered list that continues the previous section, or whose own title
    // looks like a list label/punctuation label, stay as body content even if
    // the model called them headings.
    for (const candidate of candidates) {
        if (shouldForceBody(candidate.node, hints.get(candidate.node.nodeId))) {
            decisionsByNode.set(candidate.node.nodeId, {
                nodeId: candidate.node.nodeId,
                action: "body",
            });
        }
    }
    const decisions = [...decisionsByNode.values()];
    if (decisions.length === 0) {
        return { sections, reviewed: false, reason: "LLM returned no usable decisions" };
    }

    const classified = applyTreeReview(sections, decisions);
    if (!validateReviewedTree(sections, classified)) {
        return { sections, reviewed: false, reason: "reviewed tree failed validation" };
    }

    const headings = collectHeadingCandidates(classified);
    if (headings.length === 0) {
        return { sections: classified, reviewed: true };
    }

    // Phase 2: assign levels to the filtered outline globally. Windows are
    // sequential and pass the currently open hierarchy so a split outline
    // continues the same branch instead of restarting levels.
    const windows = splitLevelingWindows(headings, maxInputChars);
    const assigned = new Map<string, number>();
    const stack: Array<{ level: number; title: string }> = [];

    for (const window of windows) {
        const prompt = buildLevelingPrompt(window, stack, fallbackTitle);
        if (prompt.length > maxInputChars) {
            return {
                sections,
                reviewed: false,
                reason: `review input too large (${prompt.length} chars)`,
            };
        }
        let output: z.infer<typeof treeLevelingOutputSchema> | null | undefined;
        try {
            const response = await generateText({
                model,
                instructions: TREE_LEVELING_INSTRUCTIONS,
                output: Output.object({ schema: treeLevelingOutputSchema }),
                prompt,
            });
            output = response.output;
        } catch (error) {
            return { sections, reviewed: false, reason: `LLM review failed: ${describeLlmError(error)}` };
        }

        const windowIds = new Set(window.map(({ node }) => node.nodeId));
        const windowLevels = new Map<string, number>();
        for (const item of output?.levels ?? []) {
            if (
                !windowIds.has(item.nodeId) ||
                windowLevels.has(item.nodeId) ||
                !Number.isInteger(item.level) ||
                item.level < 1 ||
                item.level > 6
            ) {
                continue;
            }
            windowLevels.set(item.nodeId, item.level);
        }
        if (windowLevels.size === 0) {
            return { sections, reviewed: false, reason: "LLM returned no usable heading levels" };
        }

        for (const candidate of window) {
            const level =
                windowLevels.get(candidate.node.nodeId) ??
                Math.min(6, Math.max(1, candidate.level));
            assigned.set(candidate.node.nodeId, level);
            while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
                stack.pop();
            }
            stack.push({
                level,
                title: truncate(sanitizeLine(candidate.node.title), 200),
            });
        }
    }

    const levels = normalizeHeadingLevels(headings, assigned, fallbackTitle);
    const levelDecisions: TreeReviewDecision[] = headings.map(({ node }, index) => ({
        nodeId: node.nodeId,
        action: "heading",
        level: levels[index]!,
    }));
    const reviewed = applyTreeReview(classified, levelDecisions);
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
