import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createDb } from "../src/db/client";
import {
    findDocuments,
    findInCollection,
    findInDocument,
    getCollection,
    getDocumentOutline,
    readSection,
} from "../src/db/read";
import { enqueueJob } from "../src/db/write";
import { stageDocument } from "../src/indexer/docsJob";
import { processDocumentJob } from "../src/indexer/worker";
import type { Job } from "../src/types/indexer";
import { parseHeadingOutline, parsePromptJsonArray, startMockLlm } from "./helpers/mock-llm";

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("indexer worker pipeline", () => {
    let db: SQL;
    let mock: ReturnType<typeof startMockLlm>;
    let docsJobDir = "";
    let collectionId = "";
    let docId = "";
    let stagedDirectory = "";
    let processed: Job | null = null;
    const reviewItems: Array<{ nodeId: string; title: string }> = [];
    const summaryPayloads: Array<Array<{ nodeId: string; title: string; text: string }>> = [];
    let cardCalls = 0;

    const run = Math.random().toString(36).slice(2, 10);
    collectionId = `test-pipeline-${run}`;
    docId = `doc-pipeline-${run}`;

    beforeAll(async () => {
        db = createDb(databaseUrl);
        await db`
            insert into collections (id, name, description)
            values (${collectionId}, 'Pipeline Test', 'Worker pipeline test')
        `;

        mock = startMockLlm(({ system, user }) => {
            if (system.includes("review the heading outline")) {
                const items = parsePromptJsonArray<{ nodeId: string; title: string }>(
                    user,
                    "Heading candidates (JSON):\n",
                );
                reviewItems.push(...items);
                const decisions = items.map((item) => {
                    if (item.title === "Procedimiento.") {
                        return { nodeId: item.nodeId, action: "body" };
                    }
                    return { nodeId: item.nodeId, action: "heading" };
                });
                return JSON.stringify({ decisions });
            }
            if (system.includes("assign logical heading levels")) {
                const items = parseHeadingOutline(user);
                return JSON.stringify({
                    levels: items.map((item) => ({
                        nodeId: item.nodeId,
                        level:
                            item.title === "Manual de Operaciones"
                                ? 1
                                : item.title === "Historial"
                                  ? 3
                                  : 2,
                    })),
                });
            }
            if (system.includes("catalog cards")) {
                cardCalls += 1;
                return JSON.stringify({
                    name: "Manual Revisado",
                    summary: "Operaciones y procedimientos internos.",
                    keywords: ["manual", "operaciones"],
                    language: "spa",
                });
            }
            if (system.includes("summarize sections")) {
                const payload = parsePromptJsonArray<{ nodeId: string; title: string; text: string }>(
                    user,
                    "Sections to summarize (JSON):\n",
                );
                summaryPayloads.push(payload);
                return JSON.stringify({
                    summaries: payload.map((item) => ({
                        nodeId: item.nodeId,
                        summary: `Resumen de ${item.title}`,
                    })),
                });
            }
            return JSON.stringify({});
        });

        await mkdir("/tmp/opencode", { recursive: true });
        docsJobDir = await mkdtemp(join("/tmp/opencode", "alexandria-pipeline-"));

        const longBody = [
            ...Array.from(
                { length: 10 },
                (_, index) =>
                    `Oración ${index + 1} sobre calibración y mediciones con contenido suficiente para ocupar espacio.`,
            ),
            "La calibración trimestral se documenta en el anexo técnico.",
            ...Array.from(
                { length: 6 },
                (_, index) =>
                    `Nota adicional ${index + 1} sobre calibración y control de calidad del proceso.`,
            ),
        ].join(" ");

        const markdown = [
            "# Manual de Operaciones",
            "",
            "Introducción general del manual.",
            "",
            "## Resumen",
            "",
            "Resumen breve.",
            "",
            "## Procedimiento.",
            "",
            "Este texto pertenece a la sección anterior tras la revisión.",
            "",
            "## Historial",
            "",
            "Contenido del historial.",
            "",
            "## Larga",
            "",
            longBody,
            "",
            "## Cierre",
            "",
            "Contenido final.",
            "",
        ].join("\n");

        const staged = await stageDocument({
            data: new TextEncoder().encode(markdown),
            originalName: "manual.md",
            docId,
            collectionId,
            baseDir: docsJobDir,
        });
        stagedDirectory = staged.directory;
        const queued = await enqueueJob(db, {
            collectionId,
            docId,
            sourceUri: staged.sourceUri,
        });
        await db`
            update jobs
            set status = 'running', started_at = now(), attempts = attempts + 1
            where id = ${queued.id}
        `;
        const running: Job = {
            ...queued,
            status: "running",
            attempts: queued.attempts + 1,
            startedAt: new Date(),
        };
        processed = await processDocumentJob(db, running, {
            llm: mock.llm,
            docsJobDir,
            maxNodeChars: 300,
            maxAttempts: 1,
        });
    });

    afterAll(async () => {
        mock?.stop();
        if (db) {
            await db`delete from collections where id in (${collectionId})`;
            await db.close();
        }
        if (docsJobDir) {
            await rm(docsJobDir, { recursive: true, force: true });
        }
    });

    test("runs LLM tree review, chunks large sections and publishes the card with language", async () => {
        expect(processed?.status).toBe("done");
        expect(processed?.error).toBeNull();
        expect(reviewItems.map((item) => item.title).sort()).toEqual(
            [
                "Cierre",
                "Historial",
                "Larga",
                "Manual de Operaciones",
                "Procedimiento.",
                "Resumen",
            ].sort(),
        );
        expect(cardCalls).toBe(1);
        await expect(stat(stagedDirectory)).rejects.toThrow();

        const collection = await getCollection(db, collectionId);
        expect(collection?.documents).toEqual([
            {
                id: docId,
                name: "Manual Revisado",
                summary: "Operaciones y procedimientos internos.",
                keywords: ["manual", "operaciones"],
                language: "es",
            },
        ]);

        const outline = await getDocumentOutline(db, docId, null, { depth: 5, maxNodes: 100 });
        expect(outline).not.toBeNull();
        expect(outline!.document.language).toBe("es");
        const root = outline!.nodes[0]!;
        expect(root.title).toBe("Manual de Operaciones");
        expect(root.structure).toBe("h1");
        expect(root.children?.map((node) => node.title)).toEqual(["Resumen", "Larga", "Cierre"]);

        const resumen = root.children?.[0];
        expect(resumen?.structure).toBe("h2");
        expect(resumen?.children?.map((node) => node.title)).toEqual(["Historial"]);
        expect(resumen?.children?.[0]?.structure).toBe("h3");

        const resumenSection = await readSection(db, docId, resumen!.nodeId);
        expect(resumenSection?.text).toContain("Resumen breve.");
        expect(resumenSection?.text).toContain("Procedimiento.");
        expect(resumenSection?.text).toContain(
            "Este texto pertenece a la sección anterior tras la revisión.",
        );
        expect(resumenSection?.summary).toBe("Resumen de Resumen");

        const historialSection = await readSection(db, docId, resumen!.children![0]!.nodeId);
        expect(historialSection?.structure).toBe("h3");
        expect(historialSection?.text).toBe("Contenido del historial.");

        const larga = root.children?.[1];
        expect(larga?.title).toBe("Larga");
        expect(larga?.structure).toBe("h2");
        expect(larga?.summary).toBe("Resumen de Larga");
        const largaSection = await readSection(db, docId, larga!.nodeId);
        expect(largaSection?.text).toBeUndefined();
        expect(largaSection?.textLength).toBe(0);
        expect(largaSection?.truncated).toBe(false);
        const chunkChildren = largaSection?.children ?? [];
        expect(chunkChildren.length).toBeGreaterThan(2);
        expect(chunkChildren.every((child) => child.structure === "chunk")).toBe(true);
        expect(chunkChildren.every((child) => child.summary === undefined)).toBe(true);
        expect(chunkChildren.map((child) => child.title)).toEqual(
            chunkChildren.map((_, index) => `Larga (Part ${index + 1})`),
        );
        for (const chunk of chunkChildren) {
            const chunkSection = await readSection(db, docId, chunk.nodeId);
            expect(chunkSection?.text?.length ?? 0).toBeLessThanOrEqual(300);
            expect(chunkSection?.summary).toBeUndefined();
        }

        // The node-size invariant holds for every persisted node.
        const rows = Array.from(
            await db<{ maxLen: number | null; chunkCount: number }[]>`
                select
                    max(length("text"))::int as "maxLen",
                    count(*) filter (where structure = 'chunk')::int as "chunkCount"
                from nodes
                where doc_id = ${docId}
            `,
        );
        expect(rows[0]?.maxLen ?? 0).toBeLessThanOrEqual(300);
        expect(rows[0]?.chunkCount).toBe(chunkChildren.length);

        // Chunks are not summarized; every real node with text got a summary.
        const summarizedItems = summaryPayloads.flat();
        expect(summarizedItems).toHaveLength(5);
        expect(summarizedItems.some((item) => item.title.includes("(Part"))).toBe(false);
        expect(summarizedItems.map((item) => item.title).sort()).toEqual(
            ["Cierre", "Historial", "Larga", "Manual de Operaciones", "Resumen"].sort(),
        );
        const chunkSummaryRows = Array.from(
            await db<{ summary: string | null }[]>`
                select summary from nodes where doc_id = ${docId} and structure = 'chunk'
            `,
        );
        expect(chunkSummaryRows.every((row) => row.summary === null)).toBe(true);
    });

    test("published tree is searchable with the document language", async () => {
        const cards = await findDocuments(db, collectionId, "operaciones");
        expect(cards.map((card) => card.id)).toEqual([docId]);
        expect(cards[0]?.language).toBe("es");

        const demotedHits = await findInDocument(db, docId, "procedimiento", 10);
        expect(demotedHits.map((hit) => hit.title)).toEqual(["Resumen"]);
        expect(demotedHits[0]?.path).toEqual(["Manual de Operaciones"]);
        expect(demotedHits[0]?.snippet).toContain("**");
        expect("text" in demotedHits[0]!).toBe(false);

        const chunkHits = await findInDocument(db, docId, "calibraciones", 10);
        expect(chunkHits.length).toBeGreaterThan(0);
        expect(chunkHits.some((hit) => hit.title.startsWith("Larga (Part"))).toBe(true);
        const chunkHit = chunkHits.find((hit) => hit.title.startsWith("Larga (Part"))!;
        expect(chunkHit.path).toEqual(["Manual de Operaciones", "Larga"]);
        expect(chunkHit.snippet).toContain("**calibración**");

        const collectionHits = await findInCollection(db, collectionId, "calibraciones", 10);
        expect(collectionHits.length).toBeGreaterThan(0);
        expect(collectionHits[0]?.docId).toBe(docId);
        expect(collectionHits[0]?.docName).toBe("Manual Revisado");
    });
});
