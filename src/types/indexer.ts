import type { SQL } from "bun";
import type { LlmConfig } from "./ai";
import type { ApiKeyAuthConfig } from "./auth";

// Jobs queue

export type JobStatus = "queued" | "running" | "done" | "failed";

export type Job = {
    id: number;
    collectionId: string;
    docId: string;
    sourceUri: string;
    status: JobStatus;
    attempts: number;
    error: string | null;
    createdAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
};

export type NewJob = {
    collectionId: string;
    docId: string;
    sourceUri: string;
};

export type JobRow = {
    id: number | string | bigint;
    collection_id: string;
    doc_id: string;
    source_uri: string;
    status: JobStatus;
    attempts: number;
    error: string | null;
    created_at: Date;
    started_at: Date | null;
    finished_at: Date | null;
};

// Indexer config and runtime

export type IndexerConfig = {
    databaseUrl: string | undefined;
    port: number;
    docsJobDir: string;
    maxFileBytes: number;
    staleJobMinutes: number;
    pollIntervalMs: number;
    llm: LlmConfig;
    ocr: HostedOcrOptions | null;
    maxNodeChars: number;
    concurrency: number;
    auth: ApiKeyAuthConfig;
};

export type IndexerAppDeps = {
    db: SQL;
    docsJobDir: string;
    maxFileBytes: number;
    auth?: ApiKeyAuthConfig;
    /** Called after a job is durably enqueued so idle worker slots can wake immediately. */
    onJobEnqueued?: () => void;
};

export type RunningIndexer = {
    config: IndexerConfig;
    server: ReturnType<typeof Bun.serve>;
    stop: () => Promise<void>;
};

export type JsonObjectResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

// Conversion (anydoc)

export type ConvertErrorKind = "permanent" | "retryable" | "needsOcr";
export type ParseMode = "auto" | "fast" | "ocr";

/** Origin of the converted Markdown, used to decide how much to trust its headings. */
export type ConversionOrigin = "document" | "markdown" | "pdf";

/**
 * Format-agnostic content block:
 * - native documents yield heading blocks directly from their structural model;
 * - everything else is represented as content blocks (paragraphs, tables, ...).
 */
export type ConvertedBlock =
    | { kind: "heading"; level: number; text: string }
    | { kind: "content"; markdown: string };

export type HostedOcrOptions = {
    parseMode: ParseMode;
    apiKey?: string;
    apiUrl?: string;
};

export type ConvertDocumentOptions = {
    originalName?: string;
    maxBytes?: number;
    ocr?: "reject" | "hosted";
    parseMode?: ParseMode;
    apiKey?: string;
    apiUrl?: string;
};

export type ConversionResult = {
    markdown: string;
    format: string;
    origin: ConversionOrigin;
    /** Native structured blocks for document-model conversions; null for Markdown/PDF. */
    blocks: ConvertedBlock[] | null;
    /** Whether hosted OCR was used for the conversion. */
    ocr: boolean;
};

/** Signals about the source used to decide whether the section outline needs LLM review. */
export type StructureContext = {
    origin: ConversionOrigin;
    ocr?: boolean;
    format?: string;
};

export type StructureAssessment = {
    needsReview: boolean;
    reasons: string[];
};

// docsJob staging

export type QueuedDocumentMeta = {
    docId: string;
    collectionId: string;
    originalName: string;
    sha256: string;
    size: number;
    enqueuedAt: string;
};

export type QueuedDocumentFailure = {
    code: string;
    message: string;
    attempts?: number;
    failedAt?: string;
};

export type StagedDocument = {
    jobKey: string;
    sourceUri: string;
    directory: string;
    meta: QueuedDocumentMeta;
};

export type ResolvedQueuedDocument = {
    jobKey: string;
    directory: string;
    sourcePath: string;
    meta: QueuedDocumentMeta;
};

// Markdown structure parser

export type BuildSectionTreeOptions = {
    fallbackTitle: string;
    maxChunkChars?: number;
    maxNodeChars?: number;
    chunk?: boolean;
};

export type BuildSectionTreeFromBlocksOptions = {
    fallbackTitle: string;
    markdown?: string;
    maxNodeChars?: number;
    chunk?: boolean;
};

export type ChunkSectionTreeOptions = {
    maxNodeChars?: number;
    markdown?: string;
};

export type RawNode = {
    title: string;
    structure: string;
    level: number;
    startIndex: number;
    endIndex: number;
    text: string | null;
    children: RawNode[];
};

export type RawChunk = {
    text: string;
    startIndex: number;
    endIndex: number;
};

// Worker

export type WorkerOptions = {
    llm: LlmConfig;
    docsJobDir?: string;
    ocr?: HostedOcrOptions | null;
    maxAttempts?: number;
    maxFileBytes?: number;
    maxNodeChars?: number;
    pollIntervalMs?: number;
    concurrency?: number;
};

export type RecoveryOptions = {
    docsJobDir?: string;
    staleJobMinutes?: number;
};

export type FailureInfo = {
    code: string;
    message: string;
    retryable: boolean;
};
