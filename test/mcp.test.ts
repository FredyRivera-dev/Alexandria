import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createDb } from "../src/db/client";
import { publishDocument } from "../src/db/write";
import { createMcpRequestHandler } from "../src/mcp/index";
import { MCP_SERVER_VERSION } from "../src/mcp/server";

const databaseUrl = process.env.DATABASE_URL;
const readerDatabaseUrl = process.env.READER_DATABASE_URL;

type JsonRpcMessage = {
    id?: number;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
};

describe.skipIf(!databaseUrl)("MCP server", () => {
    let ownerDb: SQL;
    let handlerDb: SQL;
    let closeHandler: () => Promise<void> = async () => {};
    let fetchHandler: (request: Request) => Promise<Response>;
    let nextId = 1;

    const run = Math.random().toString(36).slice(2, 10);
    const collectionId = `test-mcp-${run}`;
    const docId = `doc-mcp-${run}`;
    let longText = "";

    async function rpc(method: string, params?: Record<string, unknown>): Promise<JsonRpcMessage> {
        const id = nextId++;
        const response = await fetchHandler(
            new Request("http://127.0.0.1:3002/mcp", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json, text/event-stream",
                    Host: "127.0.0.1:3002",
                    Origin: "http://127.0.0.1:3002",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
            }),
        );
        expect(response.status).toBe(200);
        const contentType = response.headers.get("content-type") ?? "";
        const raw = await response.text();
        if (!contentType.includes("text/event-stream")) {
            return JSON.parse(raw) as JsonRpcMessage;
        }
        const messages = raw
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => JSON.parse(line.slice(5).trim()) as JsonRpcMessage);
        const message = messages.find((item) => item.id === id) ?? messages[messages.length - 1];
        expect(message).toBeDefined();
        return message!;
    }

    async function callTool(name: string, args: Record<string, unknown>) {
        const message = await rpc("tools/call", { name, arguments: args });
        expect(message.error).toBeUndefined();
        const result = message.result as {
            structuredContent?: Record<string, unknown>;
            content?: Array<{ type: string; text: string }>;
            isError?: boolean;
        };
        return result;
    }

    beforeAll(async () => {
        ownerDb = createDb(databaseUrl);
        handlerDb = readerDatabaseUrl ? createDb(readerDatabaseUrl) : ownerDb;
        await ownerDb`
            insert into collections (id, name, description)
            values (${collectionId}, 'MCP Test Collection', 'Testing MCP tools')
        `;

        longText = [
            "Los plazos indicados serán contados en días hábiles.",
            "Los plazos se computan según el calendario oficial.",
            "Los plazos vencen al finalizar la jornada.",
            "Los plazos son obligatorios para las partes.",
            "Los plazos pueden prorrogarse por causa justificada.",
            "Los plazos constan en el expediente.",
        ].join(" ");

        await publishDocument(ownerDb, {
            id: docId,
            collectionId,
            name: "Guía de Plazos MCP",
            summary: "Documento de prueba para las herramientas MCP.",
            keywords: ["plazos", "mcp"],
            language: "es",
            sourceUri: `test://${docId}`,
            sourceHash: "hash-mcp",
            nodes: [
                {
                    nodeId: "root-mcp",
                    position: 0,
                    depth: 0,
                    title: "Capítulo Uno",
                    summary: "Resumen del capítulo",
                    structure: "h1",
                    tokenCount: 4,
                },
                {
                    nodeId: "art-mcp",
                    parentId: "root-mcp",
                    position: 0,
                    depth: 1,
                    title: "Artículo 1",
                    summary: "Plazos y días",
                    structure: "h2",
                    text: longText,
                    tokenCount: 60,
                },
                {
                    nodeId: "inciso-mcp",
                    parentId: "art-mcp",
                    position: 0,
                    depth: 2,
                    title: "Inciso",
                    structure: "h3",
                    text: "El inciso regula el procedimiento administrativo.",
                    tokenCount: 10,
                },
            ],
        });

        const handler = createMcpRequestHandler(handlerDb, {
            allowedHosts: ["127.0.0.1", "localhost"],
            allowedOrigins: ["127.0.0.1", "localhost"],
        });
        fetchHandler = handler.fetch;
        closeHandler = handler.close;
    });

    afterAll(async () => {
        await closeHandler();
        if (ownerDb) {
            await ownerDb`delete from collections where id in (${collectionId})`;
            await ownerDb.close();
        }
        if (handlerDb && handlerDb !== ownerDb) {
            await handlerDb.close();
        }
    });

    test("tools/list exposes the compact, read-only tool set", async () => {
        const message = await rpc("tools/list");
        expect(message.error).toBeUndefined();
        const tools = (message.result?.tools ?? []) as Array<{
            name: string;
            description: string;
            annotations?: Record<string, unknown>;
            inputSchema?: { properties?: Record<string, unknown> };
        }>;
        expect(tools.map((tool) => tool.name).sort()).toEqual([
            "find_documents",
            "find_in_collection",
            "find_in_document",
            "get_collection",
            "get_document_outline",
            "list_collections",
            "read_section",
        ]);
        for (const tool of tools) {
            expect(tool.annotations?.readOnlyHint).toBe(true);
        }
        const outline = tools.find((tool) => tool.name === "get_document_outline");
        expect(Object.keys(outline?.inputSchema?.properties ?? {}).sort()).toEqual([
            "depth",
            "doc_id",
            "max_nodes",
            "node_id",
        ]);
        const section = tools.find((tool) => tool.name === "read_section");
        expect(Object.keys(section?.inputSchema?.properties ?? {}).sort()).toEqual([
            "doc_id",
            "max_chars",
            "node_id",
        ]);
        expect(MCP_SERVER_VERSION).toBe("1.2.0");
    });

    test("collection cards include language and missing ids return actionable errors", async () => {
        const listed = await callTool("list_collections", {});
        const collections = listed.structuredContent?.collections as Array<{ id: string; documentCount: number }>;
        expect(collections.find((item) => item.id === collectionId)?.documentCount).toBe(1);

        const result = await callTool("get_collection", { collection_id: collectionId });
        expect(result.isError).toBeUndefined();
        const collection = result.structuredContent as {
            documents: Array<Record<string, unknown>>;
        };
        expect(collection.documents).toEqual([
            {
                id: docId,
                name: "Guía de Plazos MCP",
                summary: "Documento de prueba para las herramientas MCP.",
                keywords: ["plazos", "mcp"],
                language: "es",
            },
        ]);

        const missing = await callTool("get_collection", { collection_id: "does-not-exist" });
        expect(missing.isError).toBe(true);
        expect(missing.content?.[0]?.text).toContain("not found");
    });

    test("get_document_outline bounds depth/max_nodes and omits redundant metadata", async () => {
        const shallow = await callTool("get_document_outline", {
            doc_id: docId,
            depth: 1,
            max_nodes: 10,
        });
        expect(shallow.isError).toBeUndefined();
        const shallowOut = shallow.structuredContent as {
            document: Record<string, unknown>;
            nodes: Array<Record<string, unknown>>;
            truncated: boolean;
            total: number;
        };
        expect(shallowOut.document.language).toBe("es");
        expect(shallowOut.total).toBe(3);
        expect(shallowOut.truncated).toBe(true);
        expect(shallowOut.nodes).toHaveLength(1);
        expect(shallowOut.nodes[0]?.children).toBeUndefined();
        const serialized = JSON.stringify(shallowOut);
        expect(serialized).not.toContain("docName");
        expect(serialized).not.toContain("docDescription");

        const nested = await callTool("get_document_outline", {
            doc_id: docId,
            node_id: "root-mcp",
            depth: 5,
            max_nodes: 50,
        });
        const nestedOut = nested.structuredContent as {
            nodes: Array<{ nodeId: string; children?: Array<{ nodeId: string }> }>;
            truncated: boolean;
            total: number;
        };
        expect(nestedOut.total).toBe(2);
        expect(nestedOut.truncated).toBe(false);
        expect(nestedOut.nodes.map((node) => node.nodeId)).toEqual(["art-mcp"]);
        expect(nestedOut.nodes[0]?.children?.map((node) => node.nodeId)).toEqual(["inciso-mcp"]);

        const missingDoc = await callTool("get_document_outline", { doc_id: "missing-doc" });
        expect(missingDoc.isError).toBe(true);
        const missingNode = await callTool("get_document_outline", {
            doc_id: docId,
            node_id: "missing-node",
        });
        expect(missingNode.isError).toBe(true);
        expect(missingNode.content?.[0]?.text).toContain("not found");
    });

    test("read_section slices text via max_chars and reports direct children", async () => {
        const result = await callTool("read_section", {
            doc_id: docId,
            node_id: "art-mcp",
            max_chars: 200,
        });
        expect(result.isError).toBeUndefined();
        const section = result.structuredContent as {
            nodeId: string;
            text: string;
            textLength: number;
            truncated: boolean;
            children: Array<Record<string, unknown>>;
        };
        expect(section.nodeId).toBe("art-mcp");
        expect(section.text).toHaveLength(200);
        expect(section.textLength).toBe(longText.length);
        expect(section.truncated).toBe(true);
        expect(section.children).toHaveLength(1);
        expect(section.children[0]?.nodeId).toBe("inciso-mcp");
        expect("text" in (section.children[0] ?? {})).toBe(false);

        const missing = await callTool("read_section", { doc_id: docId, node_id: "missing-node" });
        expect(missing.isError).toBe(true);
        expect(missing.content?.[0]?.text).toContain("not found");
    });

    test("search tools return compact snippets, paths and document cards", async () => {
        const documentHits = await callTool("find_in_document", {
            doc_id: docId,
            query: "plazos",
        });
        expect(documentHits.isError).toBeUndefined();
        const docPayload = documentHits.structuredContent as {
            hits: Array<Record<string, unknown>>;
        };
        expect(docPayload.hits).toHaveLength(1);
        const hit = docPayload.hits[0]!;
        expect(hit.nodeId).toBe("art-mcp");
        expect(hit.title).toBe("Artículo 1");
        expect(hit.path).toEqual(["Capítulo Uno"]);
        expect(String(hit.snippet)).toContain("**plazos**");
        expect(String(hit.snippet).length).toBeLessThan(400);
        expect("text" in hit).toBe(false);

        const collectionHits = await callTool("find_in_collection", {
            collection_id: collectionId,
            query: "procedimiento",
        });
        expect(collectionHits.isError).toBeUndefined();
        const colPayload = collectionHits.structuredContent as {
            hits: Array<Record<string, unknown>>;
        };
        expect(colPayload.hits).toHaveLength(1);
        expect(colPayload.hits[0]?.docId).toBe(docId);
        expect(colPayload.hits[0]?.docName).toBe("Guía de Plazos MCP");
        expect(colPayload.hits[0]?.nodeId).toBe("inciso-mcp");
        expect(colPayload.hits[0]?.path).toEqual(["Capítulo Uno", "Artículo 1"]);

        const cards = await callTool("find_documents", {
            collection_id: collectionId,
            query: "plazo",
        });
        const cardPayload = cards.structuredContent as {
            documents: Array<Record<string, unknown>>;
        };
        expect(cardPayload.documents.map((card) => card.id)).toEqual([docId]);
        expect(cardPayload.documents[0]?.language).toBe("es");

        const badCollection = await callTool("find_in_collection", {
            collection_id: "missing",
            query: "x",
        });
        expect(badCollection.isError).toBe(true);
        const badDocument = await callTool("find_in_document", {
            doc_id: "missing",
            query: "x",
        });
        expect(badDocument.isError).toBe(true);
    });

    test("host and origin validation reject untrusted requests", async () => {
        const body = JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" });
        const badHost = await fetchHandler(
            new Request("http://evil.example/mcp", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json, text/event-stream",
                    Host: "evil.example",
                },
                body,
            }),
        );
        expect(badHost.status).toBe(403);

        const badOrigin = await fetchHandler(
            new Request("http://127.0.0.1:3002/mcp", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json, text/event-stream",
                    Host: "127.0.0.1:3002",
                    Origin: "http://evil.example",
                },
                body,
            }),
        );
        expect(badOrigin.status).toBe(403);
    });
});
