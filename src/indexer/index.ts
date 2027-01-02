import { Hono } from "hono";
import { createDb } from "../db/client";
import { getCollection, listCollections } from "../db/read";
import { createCollection, deleteCollection, enqueueJob, getJob, retryJob, updateCollection } from "../db/write";
import type { CollectionUpdate } from "@/types/docs";
import type { IndexerAppDeps, IndexerConfig, RunningIndexer } from "@/types/indexer";
import { API_KEY_CHALLENGE, isAuthorizedApiKey } from "@/utils/auth";
import { isUniqueViolation, messageOf } from "@/utils/errors";
import { loadIndexerConfig } from "./config";
import { removeQueuedDocument, stageDocument } from "./docsJob";
import { readJsonObject } from "./utils/http";
import { generateDocId, parseJobId } from "./utils/ids";
import { recoverStaleJobs, startWorker } from "./worker";

const COLLECTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_COLLECTION_ID_LENGTH = 100;
const MAX_COLLECTION_NAME_LENGTH = 200;
const MAX_COLLECTION_DESCRIPTION_LENGTH = 4000;

function validateCollectionId(raw: unknown): { ok: true; id: string } | { ok: false; error: string } {
    if (typeof raw !== "string") {
        return { ok: false, error: "id is required" };
    }
    const id = raw.trim();
    if (!id) {
        return { ok: false, error: "id is required" };
    }
    if (id.length > MAX_COLLECTION_ID_LENGTH) {
        return { ok: false, error: `id must be at most ${MAX_COLLECTION_ID_LENGTH} characters` };
    }
    if (!COLLECTION_ID_PATTERN.test(id)) {
        return {
            ok: false,
            error: 'id must start with a letter or digit and contain only letters, digits, ".", "_" or "-"',
        };
    }
    return { ok: true, id };
}

function validateCollectionName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
    if (typeof raw !== "string") {
        return { ok: false, error: "name is required" };
    }
    const name = raw.trim();
    if (!name) {
        return { ok: false, error: "name is required" };
    }
    if (name.length > MAX_COLLECTION_NAME_LENGTH) {
        return { ok: false, error: `name must be at most ${MAX_COLLECTION_NAME_LENGTH} characters` };
    }
    return { ok: true, name };
}

function validateDescription(
    raw: unknown,
): { ok: true; description: string | null } | { ok: false; error: string } {
    if (raw === null) {
        return { ok: true, description: null };
    }
    if (typeof raw !== "string") {
        return { ok: false, error: "description must be a string or null" };
    }
    const description = raw.trim();
    if (description.length > MAX_COLLECTION_DESCRIPTION_LENGTH) {
        return { ok: false, error: `description must be at most ${MAX_COLLECTION_DESCRIPTION_LENGTH} characters` };
    }
    return { ok: true, description: description || null };
}

export function createApp(deps: IndexerAppDeps): Hono {
    const app = new Hono();

    app.use("*", async (c, next) => {
        const auth = deps.auth;
        const isHealthCheck = c.req.method === "GET" && c.req.path === "/health";
        if (auth?.enabled && !isHealthCheck && !isAuthorizedApiKey(c.req.raw, auth.apiKey)) {
            c.header("WWW-Authenticate", API_KEY_CHALLENGE);
            return c.json({ error: "Unauthorized" }, 401);
        }
        await next();
    });

    app.get("/health", (c) => c.json({ ok: true }));

    app.post("/collections", async (c) => {
        const body = await readJsonObject(c.req);
        if (!body.ok) {
            return c.json({ error: body.error }, 400);
        }

        const idResult = validateCollectionId(body.value.id);
        if (!idResult.ok) {
            return c.json({ error: idResult.error }, 400);
        }
        const nameResult = validateCollectionName(body.value.name);
        if (!nameResult.ok) {
            return c.json({ error: nameResult.error }, 400);
        }

        let description: string | null = null;
        if (body.value.description !== undefined) {
            const descriptionResult = validateDescription(body.value.description);
            if (!descriptionResult.ok) {
                return c.json({ error: descriptionResult.error }, 400);
            }
            description = descriptionResult.description;
        }

        try {
            const collection = await createCollection(deps.db, {
                id: idResult.id,
                name: nameResult.name,
                description,
            });
            return c.json({ collection }, 201);
        } catch (error) {
            if (isUniqueViolation(error)) {
                return c.json({ error: `collection "${idResult.id}" already exists` }, 409);
            }
            console.error(`[indexer] failed to create collection: ${messageOf(error)}`);
            return c.json({ error: "Could not create collection" }, 500);
        }
    });

    app.get("/collections", async (c) => {
        const collections = await listCollections(deps.db);
        return c.json({ collections });
    });

    app.get("/collections/:id", async (c) => {
        const collection = await getCollection(deps.db, c.req.param("id"));
        if (!collection) {
            return c.json({ error: `collection "${c.req.param("id")}" not found` }, 404);
        }
        return c.json({ collection });
    });

    app.patch("/collections/:id", async (c) => {
        const body = await readJsonObject(c.req);
        if (!body.ok) {
            return c.json({ error: body.error }, 400);
        }

        const changes: CollectionUpdate = {};
        if ("name" in body.value && body.value.name !== undefined) {
            const nameResult = validateCollectionName(body.value.name);
            if (!nameResult.ok) {
                return c.json({ error: nameResult.error }, 400);
            }
            changes.name = nameResult.name;
        }
        if ("description" in body.value) {
            const descriptionResult = validateDescription(body.value.description);
            if (!descriptionResult.ok) {
                return c.json({ error: descriptionResult.error }, 400);
            }
            changes.description = descriptionResult.description;
        }
        if (changes.name === undefined && changes.description === undefined) {
            return c.json({ error: "At least one of name or description is required" }, 400);
        }

        const collection = await updateCollection(deps.db, c.req.param("id"), changes);
        if (!collection) {
            return c.json({ error: `collection "${c.req.param("id")}" not found` }, 404);
        }
        return c.json({ collection });
    });

    app.delete("/collections/:id", async (c) => {
        const deleted = await deleteCollection(deps.db, c.req.param("id"));
        if (!deleted) {
            return c.json({ error: `collection "${c.req.param("id")}" not found` }, 404);
        }
        return c.body(null, 204);
    });

    app.post("/jobs", async (c) => {
        let body: Record<string, unknown>;
        try {
            body = await c.req.parseBody();
        } catch {
            return c.json({ error: "Request body must be multipart/form-data" }, 400);
        }

        const collectionId = typeof body.collectionId === "string" ? body.collectionId.trim() : "";
        if (!collectionId) {
            return c.json({ error: "collectionId is required" }, 400);
        }
        const file = body.file;
        if (!(file instanceof File)) {
            return c.json({ error: 'file is required (multipart field "file")' }, 400);
        }
        if (file.size === 0) {
            return c.json({ error: "file is empty" }, 400);
        }
        if (file.size > deps.maxFileBytes) {
            return c.json({ error: `file exceeds the ${deps.maxFileBytes} byte limit` }, 413);
        }

        const requestedDocId = typeof body.docId === "string" ? body.docId.trim() : "";
        const originalName = file.name || "document";
        const docId = requestedDocId || generateDocId(originalName);

        const collectionRows = Array.from(
            await deps.db<{ id: string }[]>`select id from collections where id = ${collectionId}`,
        );
        if (collectionRows.length === 0) {
            return c.json({ error: `collection "${collectionId}" not found` }, 404);
        }

        let staged: Awaited<ReturnType<typeof stageDocument>>;
        try {
            const data = new Uint8Array(await file.arrayBuffer());
            staged = await stageDocument({
                data,
                originalName,
                docId,
                collectionId,
                baseDir: deps.docsJobDir,
            });
        } catch (error) {
            console.error(`[indexer] failed to stage upload: ${messageOf(error)}`);
            return c.json({ error: "Could not stage upload" }, 500);
        }

        try {
            const job = await enqueueJob(deps.db, {
                collectionId,
                docId,
                sourceUri: staged.sourceUri,
            });
            deps.onJobEnqueued?.();
            return c.json({ job, sourceUri: staged.sourceUri }, 202);
        } catch (error) {
            await removeQueuedDocument(staged.jobKey, deps.docsJobDir).catch(() => {});
            console.error(`[indexer] failed to enqueue job: ${messageOf(error)}`);
            return c.json({ error: "Could not enqueue job" }, 500);
        }
    });

    app.get("/jobs/:id", async (c) => {
        const jobId = parseJobId(c.req.param("id"));
        if (jobId === null) {
            return c.json({ error: "Invalid job id" }, 400);
        }
        const job = await getJob(deps.db, jobId);
        if (!job) {
            return c.json({ error: "Job not found" }, 404);
        }
        return c.json({ job });
    });

    app.post("/jobs/:id/retry", async (c) => {
        const jobId = parseJobId(c.req.param("id"));
        if (jobId === null) {
            return c.json({ error: "Invalid job id" }, 400);
        }
        const job = await retryJob(deps.db, jobId);
        if (job) {
            return c.json({ job });
        }
        const existing = await getJob(deps.db, jobId);
        if (!existing) {
            return c.json({ error: "Job not found" }, 404);
        }
        return c.json({ error: `Job is ${existing.status}; only failed jobs can be retried` }, 409);
    });

    return app;
}

/**
 * Starts the indexer in the current process: recovery, HTTP API and worker loop.
 * The caller owns signal handling and should call `stop()` to shut it down.
 */
export async function startIndexer(config: IndexerConfig): Promise<RunningIndexer> {
    const db = createDb(config.databaseUrl);
    let worker: ReturnType<typeof startWorker> | null = null;
    let server: ReturnType<typeof Bun.serve> | null = null;

    try {
        await recoverStaleJobs(db, {
            docsJobDir: config.docsJobDir,
            staleJobMinutes: config.staleJobMinutes,
        });

        const app = createApp({
            db,
            docsJobDir: config.docsJobDir,
            maxFileBytes: config.maxFileBytes,
            auth: config.auth,
            onJobEnqueued: () => worker?.wake(),
        });

        worker = startWorker(db, {
            docsJobDir: config.docsJobDir,
            llm: config.llm,
            ocr: config.ocr,
            maxFileBytes: config.maxFileBytes,
            maxNodeChars: config.maxNodeChars,
            pollIntervalMs: config.pollIntervalMs,
            concurrency: config.concurrency,
        });

        server = Bun.serve({
            port: config.port,
            maxRequestBodySize: config.maxFileBytes + 1024 * 1024,
            fetch: app.fetch,
        });
    } catch (error) {
        worker?.stop();
        await db.close().catch(() => {});
        throw error;
    }

    if (!server || !worker) {
        await db.close().catch(() => {});
        throw new Error("Failed to start indexer");
    }

    const runningWorker = worker;
    const runningServer = server;
    let stopped = false;
    const stop = async () => {
        if (stopped) {
            return;
        }
        stopped = true;
        runningServer.stop(true);
        await runningWorker.stop();
        await db.close().catch(() => {});
    };

    return { config, server: runningServer, stop };
}

if (import.meta.main) {
    const config = loadIndexerConfig();
    const running = await startIndexer(config);

    console.log(`[indexer] listening on http://localhost:${running.server.port}`);
    console.log(`[indexer] llm: ${config.llm.client}/${config.llm.model}`);
    console.log(`[indexer] hosted OCR: ${config.ocr ? `enabled (${config.ocr.parseMode})` : "disabled"}`);
    console.log(`[indexer] API auth: ${config.auth.enabled ? "enabled" : "disabled"}`);
    console.log(`[indexer] worker concurrency: ${config.concurrency}`);

    const shutdown = async () => {
        await running.stop();
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}
