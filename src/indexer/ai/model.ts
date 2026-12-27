import {
    extractJsonMiddleware,
    NoObjectGeneratedError,
    wrapLanguageModel,
    type LanguageModel,
} from "ai";
import type { LlmConfig } from "@/types/ai";
import { messageOf } from "@/utils/errors";
import { sanitizeForDb, truncate } from "@/utils/text";
import { getProvider } from "./providers";

export class LlmEnrichmentError extends Error {
    readonly code = "llm" as const;
    readonly retryable: boolean;

    constructor(message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = "LlmEnrichmentError";
        this.retryable = options.retryable ?? true;
    }
}

export function isRetryableLlmError(error: unknown): boolean {
    const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
    if (typeof statusCode === "number") {
        return statusCode === 408 || statusCode === 409 || statusCode === 429 || statusCode >= 500;
    }
    return true;
}

/** Extracts the JSON object from model output that may include prose or markdown fences. */
export function extractJsonObjectText(text: string): string {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = (fenced?.[1] ?? text).trim();
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    return start !== -1 && end > start ? candidate.slice(start, end + 1) : candidate;
}

export function describeLlmError(error: unknown): string {
    const message = messageOf(error);
    if (!NoObjectGeneratedError.isInstance(error) || !error.text) {
        return message;
    }
    const response = truncate(sanitizeForDb(error.text).replace(/\s+/g, " ").trim(), 400);
    return `${message} (response: ${response})`;
}

export function createModel(config: LlmConfig): LanguageModel {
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
