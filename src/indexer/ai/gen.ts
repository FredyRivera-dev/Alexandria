import {
    extractJsonMiddleware,
    generateText,
    NoObjectGeneratedError,
    Output,
    wrapLanguageModel,
    type LanguageModel,
} from "ai";
import { basename, extname } from "node:path";
import { z } from "zod";
import type { CardInput, LlmConfig, SummaryCandidate, SummaryOptions } from "@/types/ai";
import { cardSchema, type Card, type SectionNode } from "@/types/docs";
import { mapWithConcurrency } from "@/utils/async";
import { messageOf } from "@/utils/errors";
import { sanitizeForDb, truncate } from "@/utils/text";
import { getProvider } from "./providers";

const CARD_INSTRUCTIONS = `You create catalog cards for documents in a knowledge base.
Use the document's own language. Respond with a single JSON object and nothing else, using exactly this shape:
{
  "name": "concise, descriptive title of at most 8 words",
  "summary": "plain-text summary of 2 to 4 sentences describing what the document covers",
  "keywords": ["5 to 10 short keywords and aliases, without duplicates"]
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

export class LlmEnrichmentError extends Error {
    readonly code = "llm" as const;
    readonly retryable: boolean;

    constructor(message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = "LlmEnrichmentError";
        this.retryable = options.retryable ?? true;
    }
}

function isRetryableLlmError(error: unknown): boolean {
    const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
    if (typeof statusCode === "number") {
        return statusCode === 408 || statusCode === 409 || statusCode === 429 || statusCode >= 500;
    }
    return true;
}

/** Extracts the JSON object from model output that may include prose or markdown fences. */
function extractJsonObjectText(text: string): string {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = (fenced?.[1] ?? text).trim();
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    return start !== -1 && end > start ? candidate.slice(start, end + 1) : candidate;
}

function describeLlmError(error: unknown): string {
    const message = messageOf(error);
    if (!NoObjectGeneratedError.isInstance(error) || !error.text) {
        return message;
    }
    const response = truncate(sanitizeForDb(error.text).replace(/\s+/g, " ").trim(), 400);
    return `${message} (response: ${response})`;
}

function createModel(config: LlmConfig): LanguageModel {
    try {
        const model = getProvider(
            config.client,
            config.baseUrl,
            config.apiKey,
            config.structuredOutputs,
        ).languageModel(config.model);
        return wrapLanguageModel({
            model,
            middleware: extractJsonMiddleware({ transform: extractJsonObjectText }),
        });
    } catch (error) {
        throw new LlmEnrichmentError(`Could not create LLM provider "${config.client}": ${messageOf(error)}`, {
            retryable: false,
            cause: error,
        });
    }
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
    return { name, summary, keywords };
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
 * Every candidate must receive a summary; any failure rejects so the job can
 * be retried instead of publishing an incomplete index.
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
