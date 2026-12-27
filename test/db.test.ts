import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createDb } from "../src/db/client";
import {
    findDocuments,
    findInCollection,
    findInDocument,
    getCollection,
    getDocumentOutline,
    listCollections,
    readSection,
} from "../src/db/read";
import { publishDocument } from "../src/db/write";
import type { OutlineTreeNode } from "../src/types/docs";

const databaseUrl = process.env.DATABASE_URL;
const readerDatabaseUrl = process.env.READER_DATABASE_URL;

function flattenOutline(nodes: OutlineTreeNode[]): OutlineTreeNode[] {
    const result: OutlineTreeNode[] = [];
    const visit = (list: OutlineTreeNode[]) => {
        for (const node of list) {
            result.push(node);
            visit(node.children ?? []);
        }
    };
    visit(nodes);
    return result;
}

describe.skipIf(!databaseUrl)("database read/write", () => {
    let db: SQL;
    let readerDb: SQL | null = null;
    const run = Math.random().toString(36).slice(2, 10);
    const collectionId = `test-db-${run}`;
    const otherCollectionId = `test-db-other-${run}`;
    const docEsId = `doc-es-${run}`;
    const docEnId = `doc-en-${run}`;
    const docEoId = `doc-eo-${run}`;
    const docBigId = `doc-big-${run}`;
    const docOtherId = `doc-other-${run}`;
    let longSpanishText = "";

    beforeAll(async () => {
        db = createDb(databaseUrl);
        await db`
            insert into collections (id, name, description)
            values
                (${collectionId}, 'Read/Write Test', 'Fixture collection'),
                (${otherCollectionId}, 'Other Collection', null)
        `;

        longSpanishText = [
            "Los plazos indicados serán contados en días hábiles.",
            "Los plazos se computan según el calendario oficial.",
            "Los plazos vencen al finalizar la jornada.",
            "Los plazos son obligatorios para las partes.",
            "Los plazos pueden prorrogarse por causa justificada.",
            "Los plazos constan en el expediente.",
            "Los plazos se notifican por escrito.",
            "Los plazos quedan sujetos a revisión.",
        ].join(" ");

        await publishDocument(db, {
            id: docEsId,
            collectionId,
            name: "Guía de Plazos",
            summary: "Documento sobre plazos y días hábiles.",
            keywords: ["plazos", "días"],
            language: "es",
            sourceUri: `test://${docEsId}`,
            sourceHash: "hash-es",
            nodes: [
                {
                    nodeId: "root-es",
                    parentId: null,
                    position: 0,
                    depth: 0,
                    title: "Capítulo Uno",
                    summary: "Resumen del capítulo",
                    structure: "h1",
                    tokenCount: 4,
                },
                {
                    nodeId: "art-1",
                    parentId: "root-es",
                    position: 0,
                    depth: 1,
                    title: "Artículo 1",
                    summary: "Plazos y días",
                    structure: "h2",
                    text: longSpanishText,
                    tokenCount: 80,
                },
                {
                    nodeId: "inciso-1",
                    parentId: "art-1",
                    position: 0,
                    depth: 2,
                    title: "Inciso",
                    structure: "h3",
                    text: "El inciso regula el procedimiento administrativo.",
                    tokenCount: 10,
                },
                {
                    nodeId: "art-2",
                    parentId: "root-es",
                    position: 1,
                    depth: 1,
                    title: "Artículo 2",
                },
            ],
        });

        await publishDocument(db, {
            id: docEnId,
            collectionId,
            name: "Operations Guide",
            summary: "Guide about agency operations and compliance.",
            keywords: ["ops", "compliance"],
            language: "en",
            sourceUri: `test://${docEnId}`,
            sourceHash: "hash-en",
            nodes: [
                {
                    nodeId: "root-en",
                    position: 0,
                    title: "Guide",
                    structure: "h1",
                },
                {
                    nodeId: "ops-en",
                    parentId: "root-en",
                    position: 0,
                    depth: 1,
                    title: "Operations",
                    summary: "Agency operations",
                    structure: "h2",
                    text: "The agency runs programs. The policy governs compliance and the staff works daily.",
                    tokenCount: 20,
                },
            ],
        });

        await publishDocument(db, {
            id: docEoId,
            collectionId,
            name: "Esperanto Guide",
            summary: "Documento pri mondaj aferoj.",
            keywords: ["mondo"],
            language: "eo",
            sourceUri: `test://${docEoId}`,
            sourceHash: "hash-eo",
            nodes: [
                {
                    nodeId: "root-eo",
                    position: 0,
                    title: "Mondo",
                    structure: "h1",
                    text: "La mondo estas bela kaj granda.",
                },
            ],
        });

        await publishDocument(db, {
            id: docOtherId,
            collectionId: otherCollectionId,
            name: "Otro documento",
            summary: "Documento sobre plazos.",
            keywords: ["plazos"],
            language: "es",
            sourceUri: `test://${docOtherId}`,
            sourceHash: "hash-other",
            nodes: [
                {
                    nodeId: "root-other",
                    position: 0,
                    title: "Capítulo",
                    structure: "h1",
                    text: "Los plazos de esta otra colección.",
                },
            ],
        });

        const bigNodes = [
            {
                nodeId: "big-root",
                position: 0,
                depth: 0,
                title: "Big Root",
                summary: "Root summary",
                structure: "h1",
                tokenCount: 2,
            },
            ...Array.from({ length: 160 }, (_, index) => ({
                nodeId: `big-${String(index + 1).padStart(3, "0")}`,
                parentId: "big-root",
                position: index,
                depth: 1,
                title: `Section ${String(index + 1).padStart(4, "0")}`,
                summary: `Summary for section ${index + 1} with useful details.`,
                structure: "h2",
                tokenCount: 12,
            })),
        ];
        await publishDocument(db, {
            id: docBigId,
            collectionId,
            name: "Big Tree",
            summary: "Document with many outline nodes.",
            keywords: ["tree"],
            language: "en",
            sourceUri: `test://${docBigId}`,
            sourceHash: "hash-big",
            nodes: bigNodes,
        });

        if (readerDatabaseUrl) {
            readerDb = createDb(readerDatabaseUrl);
        }
    });

    afterAll(async () => {
        if (db) {
            await db`delete from collections where id in (${collectionId}, ${otherCollectionId})`;
            await db.close();
        }
        if (readerDb) {
            await readerDb.close();
        }
    });

    test("document cards persist and return the detected language", async () => {
        const collection = await getCollection(db, collectionId);
        expect(collection).not.toBeNull();
        const cards = new Map(collection!.documents.map((card) => [card.id, card]));
        expect(cards.get(docEsId)?.language).toBe("es");
        expect(cards.get(docEnId)?.language).toBe("en");
        expect(cards.get(docEoId)?.language).toBe("eo");

        const collections = await listCollections(db);
        const listed = collections.find((item) => item.id === collectionId);
        expect(listed?.documentCount).toBe(4);
    });

    test("document search is language-aware and scoped to the collection", async () => {
        const spanishHits = await findDocuments(db, collectionId, "plazo");
        expect(spanishHits.map((card) => card.id)).toEqual([docEsId]);
        expect(spanishHits[0]?.language).toBe("es");

        const otherHits = await findDocuments(db, otherCollectionId, "plazo");
        expect(otherHits.map((card) => card.id)).toEqual([docOtherId]);

        const englishHits = await findDocuments(db, collectionId, "compliance");
        expect(englishHits.map((card) => card.id)).toEqual([docEnId]);
        expect(englishHits[0]?.language).toBe("en");
    });

    test("node search uses the document language, returns bounded snippets and ancestor paths", async () => {
        const spanishHits = await findInDocument(db, docEsId, "plazos", 10);
        expect(spanishHits).toHaveLength(1);
        const hit = spanishHits[0]!;
        expect(hit.nodeId).toBe("art-1");
        expect(hit.title).toBe("Artículo 1");
        expect(hit.summary).toBe("Plazos y días");
        expect(hit.structure).toBe("h2");
        expect(hit.tokenCount).toBe(80);
        expect(hit.path).toEqual(["Capítulo Uno"]);
        expect(hit.snippet).toContain("**plazos**");
        expect(hit.snippet.length).toBeLessThan(400);
        expect("text" in hit).toBe(false);

        const accentHits = await findInDocument(db, docEsId, "dias", 10);
        expect(accentHits).toHaveLength(1);
        expect(accentHits[0]?.nodeId).toBe("art-1");
        expect(accentHits[0]?.snippet).toContain("**días**");

        const nestedHits = await findInDocument(db, docEsId, "procedimiento", 10);
        expect(nestedHits).toHaveLength(1);
        expect(nestedHits[0]?.nodeId).toBe("inciso-1");
        expect(nestedHits[0]?.path).toEqual(["Capítulo Uno", "Artículo 1"]);

        // English stemming: "running" matches "runs" (would not match under 'simple').
        const englishHits = await findInDocument(db, docEnId, "running", 10);
        expect(englishHits).toHaveLength(1);
        expect(englishHits[0]?.nodeId).toBe("ops-en");
        expect(englishHits[0]?.path).toEqual(["Guide"]);
        expect(englishHits[0]?.snippet).toContain("runs");

        const stemmed = await findInDocument(db, docEnId, "govern", 10);
        expect(stemmed.map((item) => item.nodeId)).toEqual(["ops-en"]);

        // Unsupported language ("eo") falls back to 'simple' (no stemming).
        expect(await findInDocument(db, docEoId, "mondoj", 10)).toEqual([]);
        const exactHits = await findInDocument(db, docEoId, "mondo", 10);
        expect(exactHits.map((item) => item.nodeId)).toEqual(["root-eo"]);

        expect(await findInDocument(db, docEsId, "inexistente", 10)).toEqual([]);
        expect(await findInDocument(db, docEsId, "plazos", 1)).toHaveLength(1);
    });

    test("collection node search returns document metadata and stays inside the collection", async () => {
        const hits = await findInCollection(db, collectionId, "plazos", 10);
        expect(hits).toHaveLength(1);
        expect(hits[0]?.docId).toBe(docEsId);
        expect(hits[0]?.docName).toBe("Guía de Plazos");
        expect(hits[0]?.nodeId).toBe("art-1");
        expect(hits[0]?.path).toEqual(["Capítulo Uno"]);
        expect(hits[0]?.snippet).toContain("**plazos**");

        const otherHits = await findInCollection(db, otherCollectionId, "plazos", 10);
        expect(otherHits).toHaveLength(1);
        expect(otherHits[0]?.docId).toBe(docOtherId);
        expect(otherHits[0]?.path).toEqual([]);

        // Mixed-language collections search each document with its own language config.
        const englishHits = await findInCollection(db, collectionId, "running", 10);
        expect(englishHits.map((hit) => hit.nodeId)).toEqual(["ops-en"]);
        expect(englishHits[0]?.docId).toBe(docEnId);
        expect(englishHits[0]?.snippet).toContain("**runs**");
    });

    test("outline is compact, depth/maxNodes bounded and reports totals", async () => {
        const depth1 = await getDocumentOutline(db, docEsId, null, { depth: 1 });
        expect(depth1).not.toBeNull();
        expect(depth1!.document.language).toBe("es");
        expect(depth1!.total).toBe(4);
        expect(depth1!.truncated).toBe(true);
        expect(depth1!.nodes).toHaveLength(1);
        expect(depth1!.nodes[0]?.title).toBe("Capítulo Uno");
        expect(depth1!.nodes[0]?.children).toBeUndefined();
        expect(depth1!.nodes[0]?.hasChildren).toBe(true);
        const serialized1 = JSON.stringify(depth1);
        expect(serialized1).not.toContain("docName");
        expect(serialized1).not.toContain("docDescription");

        const depth2 = await getDocumentOutline(db, docEsId, null, { depth: 2 });
        expect(depth2!.total).toBe(4);
        expect(depth2!.truncated).toBe(true);
        const root = depth2!.nodes[0]!;
        expect(root.children?.map((node) => node.nodeId)).toEqual(["art-1", "art-2"]);
        expect(root.children?.[0]?.children).toBeUndefined();
        expect(root.children?.[0]?.hasChildren).toBe(true);
        // Null optional fields are omitted, not serialized as null.
        const emptyLeaf = root.children?.[1];
        expect(emptyLeaf && Object.keys(emptyLeaf).sort()).toEqual(["hasChildren", "nodeId", "title"]);
        expect("summary" in (emptyLeaf ?? {})).toBe(false);
        expect("structure" in (emptyLeaf ?? {})).toBe(false);
        expect("tokenCount" in (emptyLeaf ?? {})).toBe(false);

        const capped = await getDocumentOutline(db, docEsId, null, { depth: 5, maxNodes: 2 });
        expect(capped!.total).toBe(4);
        expect(capped!.truncated).toBe(true);
        expect(flattenOutline(capped!.nodes).map((node) => node.nodeId)).toEqual(["root-es", "art-1"]);

        const full = await getDocumentOutline(db, docEsId, null, { depth: 5, maxNodes: 50 });
        expect(full!.total).toBe(4);
        expect(full!.truncated).toBe(false);
        expect(flattenOutline(full!.nodes).map((node) => node.nodeId)).toEqual([
            "root-es",
            "art-1",
            "inciso-1",
            "art-2",
        ]);

        const childrenOfRoot = await getDocumentOutline(db, docEsId, "root-es", { depth: 5, maxNodes: 50 });
        expect(childrenOfRoot!.document.id).toBe(docEsId);
        expect(childrenOfRoot!.total).toBe(3);
        expect(childrenOfRoot!.truncated).toBe(false);
        expect(childrenOfRoot!.nodes.map((node) => node.nodeId)).toEqual(["art-1", "art-2"]);
        expect(childrenOfRoot!.nodes[0]?.children?.map((node) => node.nodeId)).toEqual(["inciso-1"]);

        const leaf = await getDocumentOutline(db, docEsId, "art-2", { depth: 5 });
        expect(leaf!.nodes).toEqual([]);
        expect(leaf!.total).toBe(0);
        expect(leaf!.truncated).toBe(false);

        const unknown = await getDocumentOutline(db, docEsId, "missing-node", { depth: 5 });
        expect(unknown!.nodes).toEqual([]);
        expect(unknown!.total).toBe(0);
        expect(unknown!.truncated).toBe(false);
        expect(await getDocumentOutline(db, "missing-doc", null)).toBeNull();
    });

    test("large outlines stay bounded by maxNodes and by payload size", async () => {
        const big = await getDocumentOutline(db, docBigId, null, { depth: 2 });
        expect(big).not.toBeNull();
        expect(big!.total).toBe(161);
        expect(big!.truncated).toBe(true);
        expect(big!.nodes).toHaveLength(1);
        expect(big!.nodes[0]?.children).toHaveLength(149);
        const serialized = JSON.stringify(big);
        expect(serialized.length).toBeLessThan(35_000);
        expect(serialized).not.toContain("docName");
        expect(serialized).not.toContain("docDescription");
        // The top level alone is tiny, and deeper levels remain reachable through node_id.
        const shallow = await getDocumentOutline(db, docBigId, null, { depth: 1 });
        expect(JSON.stringify(shallow).length).toBeLessThan(1000);
        expect(shallow!.total).toBe(161);
        expect(shallow!.truncated).toBe(true);
    });

    test("read_section slices long text and returns direct children metadata only", async () => {
        const section = await readSection(db, docEsId, "art-1", { maxChars: 200 });
        expect(section).not.toBeNull();
        expect(section!.text).toHaveLength(200);
        expect(section!.textLength).toBe(longSpanishText.length);
        expect(section!.truncated).toBe(true);
        expect(section!.hasChildren).toBe(true);
        expect(section!.children).toHaveLength(1);
        expect(section!.children[0]?.nodeId).toBe("inciso-1");
        expect("text" in (section!.children[0] ?? {})).toBe(false);

        const root = await readSection(db, docEsId, "root-es");
        expect(root!.text).toBeUndefined();
        expect(root!.textLength).toBe(0);
        expect(root!.truncated).toBe(false);
        expect(root!.children.map((child) => child.nodeId)).toEqual(["art-1", "art-2"]);

        const leaf = await readSection(db, docEsId, "art-2");
        expect(leaf!.text).toBeUndefined();
        expect(leaf!.children).toEqual([]);
        expect(leaf!.hasChildren).toBe(false);
        expect(await readSection(db, docEsId, "missing-node")).toBeNull();
    });

    test("read-only reader role can run every read query including search", async () => {
        if (!readerDb) {
            return;
        }
        const collection = await getCollection(readerDb, collectionId);
        expect(collection?.documents.length).toBe(4);
        const outline = await getDocumentOutline(readerDb, docEsId, null, { depth: 2 });
        expect(outline?.total).toBe(4);
        const section = await readSection(readerDb, docEsId, "art-1", { maxChars: 200 });
        expect(section?.truncated).toBe(true);
        expect((await findDocuments(readerDb, collectionId, "plazo")).map((d) => d.id)).toEqual([docEsId]);
        expect((await findInDocument(readerDb, docEsId, "plazos", 10))[0]?.nodeId).toBe("art-1");
        expect((await findInCollection(readerDb, collectionId, "plazos", 10))[0]?.docId).toBe(docEsId);
    });
});
