import type { Clients, LlmConfig } from "@/types/ai";
import type { HostedOcrOptions, IndexerConfig, ParseMode } from "@/types/indexer";
import { loadApiKeyAuth } from "@/utils/auth";
import { parseBoolean, parseInteger } from "@/utils/env";
import { resolveDocsJobDir } from "./docsJob";
import { DEFAULT_MAX_NODE_CHARS } from "./structure";

export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_INDEXER_PORT = 3001;
export const DEFAULT_WORKER_CONCURRENCY = 3;
export const MAX_WORKER_CONCURRENCY = 8;

const CLIENTS: readonly Clients[] = ["OpenAI", "OpenAICompatible", "Anthropic", "Google", "Meta"];
const PARSE_MODES: readonly ParseMode[] = ["auto", "fast", "ocr"];

function loadLlmConfig(env: Record<string, string | undefined>): LlmConfig {
    const model = env.LLM_MODEL?.trim();
    if (!model) {
        throw new Error(
            "LLM_MODEL is required: document cards and node summaries are generated with an LLM (pass --model or set LLM_MODEL)",
        );
    }
    const clientRaw = env.LLM_CLIENT?.trim() || "OpenAICompatible";
    if (!CLIENTS.includes(clientRaw as Clients)) {
        throw new Error(`LLM_CLIENT must be one of ${CLIENTS.join(", ")}, got "${clientRaw}"`);
    }
    const client = clientRaw as Clients;
    const baseUrl = env.LLM_BASE_URL?.trim() || undefined;
    const apiKey = env.LLM_API_KEY?.trim() || undefined;
    if (client === "OpenAICompatible" && (!baseUrl || !apiKey)) {
        throw new Error("LLM_BASE_URL and LLM_API_KEY are required when LLM_CLIENT=OpenAICompatible");
    }
    return {
        client,
        model,
        ...(baseUrl ? { baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(client === "OpenAICompatible"
            ? { structuredOutputs: parseBoolean(env.LLM_STRUCTURED_OUTPUTS, false, "LLM_STRUCTURED_OUTPUTS") }
            : {}),
    };
}

function loadOcrConfig(env: Record<string, string | undefined>): HostedOcrOptions | null {
    const mode = env.INDEXER_OCR?.trim().toLowerCase();
    if (!mode || mode === "reject" || mode === "off" || mode === "false") {
        return null;
    }
    if (mode !== "hosted") {
        throw new Error(`INDEXER_OCR must be "hosted" (or unset), got "${env.INDEXER_OCR}"`);
    }
    const parseModeRaw = env.INDEXER_OCR_PARSE_MODE?.trim() || "auto";
    if (!PARSE_MODES.includes(parseModeRaw as ParseMode)) {
        throw new Error(`INDEXER_OCR_PARSE_MODE must be one of ${PARSE_MODES.join(", ")}, got "${parseModeRaw}"`);
    }
    const apiKey = env.FIRECRAWL_API_KEY?.trim() || undefined;
    const apiUrl = env.FIRECRAWL_API_URL?.trim() || undefined;
    return {
        parseMode: parseModeRaw as ParseMode,
        ...(apiKey ? { apiKey } : {}),
        ...(apiUrl ? { apiUrl } : {}),
    };
}

export function loadIndexerConfig(env: Record<string, string | undefined> = process.env): IndexerConfig {
    return {
        databaseUrl: env.DATABASE_URL?.trim() || undefined,
        port: parseInteger(env.INDEXER_PORT, DEFAULT_INDEXER_PORT, "INDEXER_PORT", { min: 1, max: 65535 }),
        docsJobDir: resolveDocsJobDir(env),
        maxFileBytes: parseInteger(env.INDEXER_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES, "INDEXER_MAX_FILE_BYTES", {
            min: 1,
        }),
        staleJobMinutes: parseInteger(env.INDEXER_STALE_JOB_MINUTES, 10, "INDEXER_STALE_JOB_MINUTES", { min: 0 }),
        pollIntervalMs: parseInteger(env.INDEXER_POLL_MS, 1000, "INDEXER_POLL_MS", { min: 1 }),
        maxNodeChars: parseInteger(env.INDEXER_MAX_NODE_CHARS, DEFAULT_MAX_NODE_CHARS, "INDEXER_MAX_NODE_CHARS", {
            min: 200,
        }),
        concurrency: parseInteger(env.INDEXER_CONCURRENCY, DEFAULT_WORKER_CONCURRENCY, "INDEXER_CONCURRENCY", {
            min: 1,
            max: MAX_WORKER_CONCURRENCY,
        }),
        llm: loadLlmConfig(env),
        ocr: loadOcrConfig(env),
        auth: loadApiKeyAuth(env, {
            enabledVar: "INDEXER_AUTH_ENABLED",
            apiKeyVar: "INDEXER_API_KEY",
        }),
    };
}
