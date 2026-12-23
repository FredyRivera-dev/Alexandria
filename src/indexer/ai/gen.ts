import { generateText, Output, type LanguageModel } from "ai";
import { basename, extname } from "node:path";
import { z } from "zod";
import type { CardInput, LlmConfig, SummaryCandidate, SummaryOptions } from "@/types/ai";
import { cardSchema, type Card, type SectionNode } from "@/types/docs";
import { mapWithConcurrency } from "@/utils/async";
import { messageOf } from "@/utils/errors";
import { sanitizeForDb } from "@/utils/text";
import { getProvider } from "./providers";

const CARD_INSTRUCTIONS = `You create catalog cards for documents in a knowledge base.
Use the document's own language. Return:
- name: a concise, descriptive title of at most 8 words.
- summary: a plain-text summary of 2 to 4 sentences describing what the document covers.
- keywords: 5 to 10 short keywords and aliases, without duplicates.
Only use facts supported by the supplied content.`;

const SUMMARY_INSTRUCTIONS = `You summarize sections of a document for a navigation index.
Use the document's language. For every nodeId in the input, return a concise plain-text summary of 1 to 2 sentences (at most 35 words) saying what the section covers.
Do not use markdown, bullets or line breaks. Do not invent information.
Return one entry for every nodeId and no others.`;

const summariesOutputSchema = z.object({
    summaries: z.array(
        z.object({
            nodeId: z.string().describe("The exact nodeId from the input"),
            summary: z.string().describe("Concise plain-text summary of the section"),
        }),
    ),
});

function createModel(config: LlmConfig): LanguageModel {
    return getProvider(config.client, config.baseUrl, config.apiKey).languageModel(config.model);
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

export function titleFromFilename(filename: string): string {
    const base = basename(filename, extname(filename));
    const title = sanitizeLine(base.replace(/[_-]+/g, " "));
    return title ? title.charAt(0).toUpperCase() + title.slice(1) : "Untitled";
}

function plainTextExcerpt(markdown: string, maxChars = 300): string {
    const plain = markdown
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/^ {0,3}#{1,6}[ \t]+/gm, "")
        .replace(/^\s*[-*+][ \t]+/gm, "")
        .replace(/^\s*\d+\.[ \t]+/gm, "")
        .replace(/[|*_`>#]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!plain) {
        return "";
    }
    if (plain.length <= maxChars) {
        return plain;
    }
    const cut = plain.slice(0, maxChars);
    const lastSpace = cut.lastIndexOf(" ");
    const excerpt = lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut;
    return `${excerpt.trim()}...`;
}

export function buildFallbackCard(input: CardInput): Card {
    const name = sanitizeLine(input.fallbackTitle).slice(0, 200) || titleFromFilename(input.originalName);
    const excerpt = plainTextExcerpt(input.markdown);
    return {
        name,
        summary: excerpt || "No summary available.",
        keywords: [],
    };
}

function collectOutline(sections: SectionNode[], limit = 40): string[] {
    const lines: string[] = [];
    const visit = (nodes: SectionNode[], depth: number) => {
        for (const node of nodes) {
            if (lines.length >= limit) {
                return;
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

function normalizeCard(card: Card, input: CardInput): Card {
    const fallback = buildFallbackCard(input);
    const name = sanitizeLine(card.name).slice(0, 200) || fallback.name;
    const summary = sanitizeSummary(card.summary) || fallback.summary;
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
    return { name, summary, keywords };
}

export async function generateDocumentCard(input: CardInput, config: LlmConfig): Promise<Card> {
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
            model: createModel(config),
            instructions: CARD_INSTRUCTIONS,
            output: Output.object({ schema: cardSchema }),
            prompt,
        });
        if (!output) {
            return buildFallbackCard(input);
        }
        return normalizeCard(output, input);
    } catch (error) {
        console.warn(`[indexer] card generation failed, using fallback: ${messageOf(error)}`);
        return buildFallbackCard(input);
    }
}

function collectSummaryCandidates(sections: SectionNode[], maxTextChars: number): SummaryCandidate[] {
    const candidates: SummaryCandidate[] = [];
    const visit = (nodes: SectionNode[]) => {
        for (const node of nodes) {
            const text = node.text?.trim();
            if (text) {
                candidates.push({
                    nodeId: node.nodeId,
                    title: node.title,
                    text: text.length > maxTextChars ? `${text.slice(0, maxTextChars)}...` : text,
                });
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
 * Generates short summaries for every node that has its own text.
 * LLM failures degrade gracefully: affected nodes simply get no summary.
 */
export async function generateNodeSummaries(
    sections: SectionNode[],
    config: LlmConfig,
    options: SummaryOptions = {},
): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const candidates = collectSummaryCandidates(sections, options.maxTextCharsPerNode ?? 4000);
    if (candidates.length === 0) {
        return result;
    }

    let model: LanguageModel;
    try {
        model = createModel(config);
    } catch (error) {
        console.warn(`[indexer] could not create LLM provider for summaries: ${messageOf(error)}`);
        return result;
    }

    const batches = makeBatches(candidates, options.maxCharsPerBatch ?? 12000, options.maxNodesPerBatch ?? 8);
    const limit = Math.max(1, Math.min(options.concurrency ?? 3, batches.length));

    await mapWithConcurrency(batches, limit, async (batch) => {
        try {
            const { output } = await generateText({
                model,
                instructions: SUMMARY_INSTRUCTIONS,
                output: Output.object({ schema: summariesOutputSchema }),
                prompt: `Sections to summarize (JSON):\n${JSON.stringify(batch)}`,
            });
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
        } catch (error) {
            console.warn(`[indexer] node summary batch failed: ${messageOf(error)}`);
        }
    });

    return result;
}
