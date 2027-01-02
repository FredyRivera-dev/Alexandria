import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createDb } from "../src/db/client";
import { claimJob, completeJob, enqueueJob } from "../src/db/write";
import { indexerEnvFromFlags, parseIndexerUpArgs } from "../src/index";
import { loadIndexerConfig } from "../src/indexer/config";
import { stageDocument } from "../src/indexer/docsJob";
import { startWorker } from "../src/indexer/worker";
import { parsePromptJsonArray, startMockLlm } from "./helpers/mock-llm";

const databaseUrl = process.env.DATABASE_URL;

const INDEXER_ENV = {
    DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5432/alexandria",
    LLM_CLIENT: "OpenAICompatible",
    LLM_MODEL: "test-model",
    LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    LLM_API_KEY: "dummy",
};

describe("worker concurrency configuration", () => {
    test("defaults to 3 and parses INDEXER_CONCURRENCY within 1-8", () => {
        expect(loadIndexerConfig({ ...INDEXER_ENV }).concurrency).toBe(3);
        expect(loadIndexerConfig({ ...INDEXER_ENV, INDEXER_CONCURRENCY: "1" }).concurrency).toBe(1);
        expect(loadIndexerConfig({ ...INDEXER_ENV, INDEXER_CONCURRENCY: "5" }).concurrency).toBe(5);
        expect(loadIndexerConfig({ ...INDEXER_ENV, INDEXER_CONCURRENCY: "8" }).concurrency).toBe(8);
        expect(() => loadIndexerConfig({ ...INDEXER_ENV, INDEXER_CONCURRENCY: "0" })).toThrow(
            "INDEXER_CONCURRENCY is out of range",
        );
        expect(() => loadIndexerConfig({ ...INDEXER_ENV, INDEXER_CONCURRENCY: "9" })).toThrow(
            "INDEXER_CONCURRENCY is out of range",
        );
        expect(() => loadIndexerConfig({ ...INDEXER_ENV, INDEXER_CONCURRENCY: "2.5" })).toThrow(
            "INDEXER_CONCURRENCY must be an integer",
        );
    });

    test("CLI --concurrency overrides INDEXER_CONCURRENCY", () => {
        const parsed = parseIndexerUpArgs(["--concurrency", "4"]);
        expect(parsed).toEqual({ ok: true, value: { help: false, concurrency: "4" } });
        if (parsed.ok) {
            const env = indexerEnvFromFlags(parsed.value, { ...INDEXER_ENV, INDEXER_CONCURRENCY: "2" });
            expect(env.INDEXER_CONCURRENCY).toBe("4");
            expect(loadIndexerConfig(env).concurrency).toBe(4);
        }

        const inline = parseIndexerUpArgs(["--concurrency=6"]);
        expect(inline).toEqual({ ok: true, value: { help: false, concurrency: "6" } });

        expect(parseIndexerUpArgs(["--concurrency"])).toEqual({
            ok: false,
            error: "--concurrency requires a value",
        });
        const invalid = parseIndexerUpArgs(["--concurrency", "nine"]);
        expect(invalid).toEqual({
            ok: true,
            value: { help: false, concurrency: "nine" },
        });
        if (invalid.ok) {
            const env = indexerEnvFromFlags(invalid.value, INDEXER_ENV);
            expect(() => loadIndexerConfig(env)).toThrow("INDEXER_CONCURRENCY must be an integer");
        }
    });
});

describe.skipIf(!databaseUrl)("concurrent job claiming", () => {
    let db: SQL;
    const run = Math.random().toString(36).slice(2, 10);
    const collectionId = `test-concurrency-${run}`;

    beforeAll(async () => {
        db = createDb(databaseUrl);
        await db`
            insert into collections (id, name, description)
            values (${collectionId}, 'Concurrency Test', 'Concurrent claim tests')
        `;
    });

    afterAll(async () => {
        if (db) {
            await db`delete from collections where id = ${collectionId}`;
            await db.close();
        }
    });

    test("claims distinct jobs concurrently without handing one out twice", async () => {
        const docIds = Array.from({ length: 4 }, (_, index) => `doc-${run}-parallel-${index}`);
        for (const docId of docIds) {
            await enqueueJob(db, {
                collectionId,
                docId,
                sourceUri: `test://${docId}`,
            });
        }

        const claimed = await Promise.all(docIds.map(() => claimJob(db)));
        const claimedJobs = claimed.filter((job) => job !== null);
        expect(claimedJobs).toHaveLength(docIds.length);
        expect(new Set(claimedJobs.map((job) => job.id)).size).toBe(docIds.length);
        expect(claimedJobs.map((job) => job.docId).sort()).toEqual([...docIds].sort());
        expect(claimedJobs.every((job) => job.status === "running" && job.attempts === 1)).toBe(true);

        for (const job of claimedJobs) {
            await completeJob(db, job.id);
        }
    });

    test("skips a queued job while another job for the same document is running", async () => {
        const docA = `doc-${run}-same-a`;
        const docB = `doc-${run}-same-b`;
        const jobA1 = await enqueueJob(db, { collectionId, docId: docA, sourceUri: `test://${docA}-1` });
        const jobA2 = await enqueueJob(db, { collectionId, docId: docA, sourceUri: `test://${docA}-2` });
        const jobB = await enqueueJob(db, { collectionId, docId: docB, sourceUri: `test://${docB}` });

        const first = await claimJob(db);
        expect(first?.id).toBe(jobA1.id);

        const second = await claimJob(db);
        expect(second?.id).toBe(jobB.id);
        expect(second?.docId).toBe(docB);

        if (first) {
            await completeJob(db, first.id);
        }

        const third = await claimJob(db);
        expect(third?.id).toBe(jobA2.id);
        expect(third?.docId).toBe(docA);

        for (const job of [second, third]) {
            if (job) {
                await completeJob(db, job.id);
            }
        }
    });
});

describe.skipIf(!databaseUrl)("dynamic worker slots", () => {
    test("releases a finished slot to the next queued job without waiting for other slots or polling", async () => {
        const db = createDb(databaseUrl);
        const run = Math.random().toString(36).slice(2, 10);
        const collectionId = `test-pool-${run}`;
        await mkdir("/tmp/opencode", { recursive: true });
        const docsJobDir = await mkdtemp(join("/tmp/opencode", "alexandria-pool-"));
        const mock = startMockLlm(async ({ system, user }) => {
            if (system.includes("catalog cards")) {
                const filename = /File name: ([^\n]+)/.exec(user)?.[1] ?? "";
                if (filename.startsWith("slow")) {
                    await Bun.sleep(1200);
                } else {
                    await Bun.sleep(40);
                }
                return JSON.stringify({
                    name: `Documento ${filename}`,
                    summary: "Resumen de prueba.",
                    keywords: ["prueba"],
                    language: "es",
                });
            }
            if (system.includes("summarize sections")) {
                const payload = parsePromptJsonArray<{ nodeId: string }>(
                    user,
                    "Sections to summarize (JSON):\n",
                );
                return JSON.stringify({
                    summaries: payload.map((item) => ({
                        nodeId: item.nodeId,
                        summary: "Resumen de sección.",
                    })),
                });
            }
            return JSON.stringify({});
        });
        let worker: ReturnType<typeof startWorker> | null = null;

        try {
            await db`
                insert into collections (id, name, description)
                values (${collectionId}, 'Pool Test', 'Dynamic slot release test')
            `;
            const enqueueDoc = async (name: string) => {
                const docId = `${name}-${run}`;
                const markdown = `# ${name}\n\nContenido de ${name}.\n`;
                const staged = await stageDocument({
                    data: new TextEncoder().encode(markdown),
                    originalName: `${name}.md`,
                    docId,
                    collectionId,
                    baseDir: docsJobDir,
                });
                return await enqueueJob(db, {
                    collectionId,
                    docId,
                    sourceUri: staged.sourceUri,
                });
            };

            const slow = await enqueueDoc("slow");
            const fast = await enqueueDoc("fast");
            const queued = await enqueueDoc("queued");

            worker = startWorker(db, {
                llm: mock.llm,
                docsJobDir,
                concurrency: 2,
                pollIntervalMs: 5000,
                maxAttempts: 1,
            });

            type JobRow = {
                id: number | string | bigint;
                status: string;
                attempts: number;
                started_at: Date | string | null;
                finished_at: Date | string | null;
            };
            let rows: JobRow[] = [];
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
                rows = Array.from(
                    await db<JobRow[]>`
                        select id, status, attempts, started_at, finished_at
                        from jobs
                        where collection_id = ${collectionId}
                        order by id
                    `,
                );
                if (
                    rows.length === 3 &&
                    rows.every((row) => row.status === "done" || row.status === "failed")
                ) {
                    break;
                }
                await Bun.sleep(50);
            }

            expect(rows).toHaveLength(3);
            expect(rows.every((row) => row.status === "done")).toBe(true);
            expect(rows.every((row) => row.attempts === 1)).toBe(true);

            const byId = new Map(rows.map((row) => [Number(row.id), row]));
            const slowRow = byId.get(slow.id)!;
            const fastRow = byId.get(fast.id)!;
            const queuedRow = byId.get(queued.id)!;
            const ms = (value: Date | string | null) =>
                value === null ? NaN : new Date(value).getTime();

            expect(ms(queuedRow.started_at)).toBeLessThan(ms(slowRow.finished_at));
            expect(ms(queuedRow.started_at)).toBeGreaterThanOrEqual(ms(fastRow.finished_at));
            expect(ms(queuedRow.started_at) - ms(fastRow.finished_at)).toBeLessThan(1000);

            const documents = Array.from(
                await db<{ count: number }[]>`
                    select count(*)::int as count
                    from documents
                    where collection_id = ${collectionId}
                `,
            );
            expect(documents[0]?.count).toBe(3);
        } finally {
            await worker?.stop();
            mock.stop();
            await db`delete from collections where id = ${collectionId}`.catch(() => {});
            await db.close().catch(() => {});
            await rm(docsJobDir, { recursive: true, force: true });
        }
    });
});
