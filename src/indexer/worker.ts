import type { SQL } from "bun";
import {
    claimJob,
    completeJob,
    failJob,
    getJob,
    listActiveJobSourceUris,
    publishDocument,
    requeueJob,
    requeueStaleJobs,
} from "../db/write";
import type { Card, SectionNode } from "@/types/docs";
import type { FailureInfo, Job, RecoveryOptions, WorkerOptions } from "@/types/indexer";
import { messageOf } from "@/utils/errors";
import { truncate } from "@/utils/text";
import {
    generateDocumentCard,
    generateNodeSummaries,
    LlmEnrichmentError,
    reviewDocumentTree,
    titleFromFilename,
} from "./ai/gen";
import { DEFAULT_WORKER_CONCURRENCY, MAX_WORKER_CONCURRENCY } from "./config";
import { convertDocument, DocumentConversionError, formatConversionError } from "./convert";
import {
    cleanupOrphanedQueuedDocuments,
    cleanupStaleTmp,
    clearQueuedDocumentFailure,
    DOCS_JOB_URI_PREFIX,
    DocsJobError,
    markQueuedDocumentFailed,
    removeQueuedDocument,
    resolveDocsJobDir,
    resolveQueuedDocument,
} from "./docsJob";
import {
    assessStructure,
    chunkSectionTree,
    DEFAULT_MAX_NODE_CHARS,
    flattenSections,
    parseSectionTree,
    parseSectionTreeFromBlocks,
} from "./structure";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_ERROR_LENGTH = 4000;

function describeFailure(error: unknown): FailureInfo {
    if (error instanceof DocumentConversionError) {
        return {
            code: error.code,
            message: formatConversionError(error),
            retryable: error.retryable,
        };
    }
    if (error instanceof DocsJobError) {
        return {
            code: error.code,
            message: `${error.code}: ${error.message}`,
            retryable: false,
        };
    }
    if (error instanceof LlmEnrichmentError) {
        return {
            code: error.code,
            message: `${error.code}: ${error.message}`,
            retryable: error.retryable,
        };
    }
    return {
        code: "indexer",
        message: `indexer: ${messageOf(error)}`,
        retryable: false,
    };
}

async function convertWithOcrFallback(
    sourcePath: string,
    originalName: string,
    options: WorkerOptions,
) {
    const baseOptions = {
        originalName,
        maxBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    };
    try {
        return await convertDocument(sourcePath, baseOptions);
    } catch (error) {
        if (error instanceof DocumentConversionError && error.code === "needsOcr" && options.ocr) {
            const { parseMode, apiKey, apiUrl } = options.ocr;
            console.warn(`[indexer] "${originalName}" needs OCR; retrying with hosted OCR (${parseMode})`);
            return await convertDocument(sourcePath, {
                ...baseOptions,
                ocr: "hosted",
                parseMode,
                ...(apiKey ? { apiKey } : {}),
                ...(apiUrl ? { apiUrl } : {}),
            });
        }
        throw error;
    }
}

/**
 * Processes one claimed job: reads the staged file from docsJob, converts it,
 * builds the section tree, generates the document card and node summaries with
 * the LLM, publishes the document atomically, and records the outcome on the
 * job row.
 */
export async function processDocumentJob(db: SQL, job: Job, options: WorkerOptions): Promise<Job | null> {
    const docsJobDir = options.docsJobDir ?? resolveDocsJobDir();
    const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);

    try {
        const queued = await resolveQueuedDocument(job.sourceUri, docsJobDir);
        await clearQueuedDocumentFailure(job.sourceUri, docsJobDir).catch(() => {});

        const converted = await convertWithOcrFallback(
            queued.sourcePath,
            queued.meta.originalName,
            options,
        );
        const fallbackTitle = titleFromFilename(queued.meta.originalName) || job.docId;
        let markdown = converted.markdown;
        let sections: SectionNode[];
        if (converted.blocks && converted.blocks.length > 0) {
            const built = parseSectionTreeFromBlocks(converted.blocks, { fallbackTitle });
            sections = built.sections;
            markdown = built.markdown;
        } else {
            sections = parseSectionTree(markdown, { fallbackTitle });
        }

        const assessment = assessStructure(sections, {
            origin: converted.origin,
            ocr: converted.ocr,
            format: converted.format,
        });
        if (assessment.needsReview) {
            console.log(
                `[indexer] reviewing heading tree for "${job.docId}" (${assessment.reasons.join(", ")})`,
            );
            const review = await reviewDocumentTree(sections, options.llm, { fallbackTitle });
            if (review.reviewed) {
                sections = review.sections;
            } else {
                console.warn(`[indexer] tree review fallback for "${job.docId}": ${review.reason}`);
            }
        }

        const maxNodeChars = options.maxNodeChars ?? DEFAULT_MAX_NODE_CHARS;
        sections = chunkSectionTree(sections, { maxNodeChars, markdown });

        const card: Card = await generateDocumentCard(
            {
                originalName: queued.meta.originalName,
                fallbackTitle,
                markdown,
                sections,
            },
            options.llm,
        );
        const summaries = await generateNodeSummaries(sections, options.llm);
        const nodes = flattenSections(sections, summaries);

        await publishDocument(db, {
            id: job.docId,
            collectionId: job.collectionId,
            name: card.name,
            summary: card.summary,
            keywords: card.keywords,
            language: card.language,
            sourceUri: job.sourceUri,
            sourceHash: queued.meta.sha256,
            nodes,
        });

        const completed = await completeJob(db, job.id);
        try {
            await removeQueuedDocument(queued.jobKey, docsJobDir);
        } catch (cleanupError) {
            console.warn(`[indexer] job ${job.id}: could not remove queued source: ${messageOf(cleanupError)}`);
        }
        console.log(`[indexer] published document "${job.docId}" (job ${job.id}, ${nodes.length} nodes)`);
        return completed ?? (await getJob(db, job.id));
    } catch (error) {
        const failure = describeFailure(error);
        const message = truncate(failure.message, MAX_ERROR_LENGTH);
        const canRetry = failure.retryable && job.attempts < maxAttempts;

        try {
            if (canRetry) {
                console.warn(
                    `[indexer] job ${job.id} retryable failure (attempt ${job.attempts}/${maxAttempts}): ${message}`,
                );
                const updated = await requeueJob(db, job.id, message);
                return updated ?? (await getJob(db, job.id));
            }

            const updated = await failJob(db, job.id, message);
            await markQueuedDocumentFailed(
                job.sourceUri,
                { code: failure.code, message, attempts: job.attempts },
                docsJobDir,
            ).catch(() => {});
            console.error(`[indexer] job ${job.id} failed: ${message}`);
            return updated ?? (await getJob(db, job.id));
        } catch (updateError) {
            console.error(`[indexer] job ${job.id}: could not record failure: ${messageOf(updateError)}`);
            return null;
        }
    }
}

/** Claims and processes one queued job. Returns its final row, or null when the queue is empty. */
export async function processNextJob(db: SQL, options: WorkerOptions): Promise<Job | null> {
    const job = await claimJob(db);
    if (!job) {
        return null;
    }
    const result = await processDocumentJob(db, job, options);
    return result ?? (await getJob(db, job.id));
}

/**
 * Startup recovery: requeues stale running jobs, removes abandoned staging
 * directories, and deletes queued document folders no active job references.
 */
export async function recoverStaleJobs(db: SQL, options: RecoveryOptions = {}): Promise<Job[]> {
    const docsJobDir = options.docsJobDir ?? resolveDocsJobDir();
    const requeued = await requeueStaleJobs(db, options.staleJobMinutes ?? 10);
    if (requeued.length > 0) {
        console.warn(`[indexer] requeued ${requeued.length} stale job(s)`);
    }
    try {
        const removed = await cleanupStaleTmp(docsJobDir);
        if (removed > 0) {
            console.warn(`[indexer] removed ${removed} stale temp director(ies)`);
        }
    } catch (error) {
        console.warn(`[indexer] could not clean up stale temp dirs: ${messageOf(error)}`);
    }
    try {
        const activeUris = await listActiveJobSourceUris(db, DOCS_JOB_URI_PREFIX);
        const removed = await cleanupOrphanedQueuedDocuments(activeUris, docsJobDir);
        if (removed > 0) {
            console.warn(`[indexer] removed ${removed} orphaned queued document folder(s)`);
        }
    } catch (error) {
        console.warn(`[indexer] could not clean up orphaned queued documents: ${messageOf(error)}`);
    }
    return requeued;
}

/**
 * Starts a dynamic pool of worker slots in the current process. Each slot claims
 * and processes one queued job at a time; as soon as it finishes (success or
 * failure), that slot immediately claims the next FIFO queued job without waiting
 * for the other slots. `claimJob` hands different jobs to concurrent slots
 * (FOR UPDATE SKIP LOCKED). `wake()` wakes idle slots after an enqueue, and
 * `stop()` stops claiming new jobs and resolves once the in-flight jobs finish.
 */
export function startWorker(
    db: SQL,
    options: WorkerOptions,
): { stop: () => Promise<void>; wake: () => void } {
    const pollIntervalMs = options.pollIntervalMs ?? 1000;
    const requested = options.concurrency ?? DEFAULT_WORKER_CONCURRENCY;
    const normalized = Number.isFinite(requested) ? Math.trunc(requested) : DEFAULT_WORKER_CONCURRENCY;
    const concurrency = Math.max(1, Math.min(MAX_WORKER_CONCURRENCY, normalized));
    const waiters = new Set<() => void>();
    let stopped = false;
    let stopPromise: Promise<void> | null = null;
    let wakeVersion = 0;

    const wakeWaiters = () => {
        for (const wake of [...waiters]) {
            wake();
        }
    };

    const sleep = (ms: number, observedVersion: number) =>
        new Promise<void>((resolve) => {
            if (stopped || wakeVersion !== observedVersion) {
                resolve();
                return;
            }
            let timer: ReturnType<typeof setTimeout>;
            const wake = () => {
                clearTimeout(timer);
                waiters.delete(wake);
                resolve();
            };
            timer = setTimeout(wake, ms);
            waiters.add(wake);
        });

    const loop = async () => {
        while (!stopped) {
            const versionBeforeClaim = wakeVersion;
            let processed = false;
            try {
                const job = await processNextJob(db, options);
                processed = job !== null;
            } catch (error) {
                console.error(`[indexer] worker loop error: ${messageOf(error)}`);
            }
            if (stopped) {
                break;
            }
            if (processed) {
                // Release this slot for the next queued job immediately.
                continue;
            }
            await sleep(pollIntervalMs, versionBeforeClaim);
        }
    };

    const loops = Array.from({ length: concurrency }, () => loop());
    return {
        wake: () => {
            if (stopped) {
                return;
            }
            wakeVersion += 1;
            wakeWaiters();
        },
        stop: () => {
            if (stopPromise) {
                return stopPromise;
            }
            stopped = true;
            wakeWaiters();
            stopPromise = Promise.all(loops).then(() => undefined);
            return stopPromise;
        },
    };
}
