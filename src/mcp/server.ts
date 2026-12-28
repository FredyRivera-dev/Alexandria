import { McpServer } from "@modelcontextprotocol/server";
import type { SQL } from "bun";
import * as z from "zod/v4";
import {
    collectionExists,
    documentExists,
    findDocuments,
    findInCollection,
    findInDocument,
    getCollection,
    getDocumentOutline,
    listCollections,
    nodeExists,
    readSection,
} from "../db/read";
import {
    collectionDetailsSchema,
    documentOutlineSchema,
    findDocumentsOutputSchema,
    findInCollectionOutputSchema,
    findInDocumentOutputSchema,
    listCollectionsOutputSchema,
    sectionSchema,
} from "./schemas";

export const MCP_SERVER_NAME = "alexandria";
export const MCP_SERVER_VERSION = "1.2.0";

const READ_ONLY_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
} as const;

const MAX_SEARCH_LIMIT = 50;

const docId = z.string().trim().min(1).describe("Document id from a document card");
const nodeId = z
    .string()
    .trim()
    .min(1)
    .describe("Node id returned by get_document_outline, read_section or a find tool");
const collectionId = z.string().trim().min(1).describe("Collection id, e.g. from list_collections");
const searchQuery = z
    .string()
    .trim()
    .min(1)
    .describe("Full-text query (websearch syntax: words, quoted phrases, OR, -exclude), matched in the document language");
const searchLimit = z
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_LIMIT)
    .optional()
    .describe(`Maximum number of results (default 10, max ${MAX_SEARCH_LIMIT})`);
const outlineDepth = z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe("Tree levels to return below the requested roots (default 1 = only the requested siblings)");
const outlineMaxNodes = z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Maximum number of nodes to return across all levels (default 150, max 500)");
const readSectionMaxChars = z
    .number()
    .int()
    .min(200)
    .max(50000)
    .optional()
    .describe("Maximum characters of section text to return (default 12000, max 50000)");

function toolError(text: string) {
    return { content: [{ type: "text" as const, text }], isError: true as const };
}

export function createMcpServer(db: SQL): McpServer {
    const server = new McpServer({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION });

    server.registerTool(
        "list_collections",
        {
            title: "List collections",
            description:
                "List the document collections available in Alexandria, with their descriptions and document counts. Start here to discover collection ids.",
            outputSchema: listCollectionsOutputSchema,
            annotations: READ_ONLY_ANNOTATIONS,
        },
        async () => {
            const collections = await listCollections(db);
            return { structuredContent: { collections } };
        },
    );

    server.registerTool(
        "get_collection",
        {
            title: "Get collection",
            description:
                "Get a collection and its document cards (id, name, summary, keywords, language). Use the card ids with get_document_outline or the find tools to navigate into a document.",
            inputSchema: z.object({
                collection_id: collectionId,
            }),
            outputSchema: collectionDetailsSchema,
            annotations: READ_ONLY_ANNOTATIONS,
        },
        async ({ collection_id }) => {
            const collection = await getCollection(db, collection_id);
            if (!collection) {
                return toolError(
                    `Collection "${collection_id}" not found. Use list_collections to see available collection ids.`,
                );
            }
            return { structuredContent: collection };
        },
    );

    server.registerTool(
        "get_document_outline",
        {
            title: "Get document outline",
            description:
                "Return the document header (id, name, summary, language) and a compact outline subtree. Without node_id the roots are the top-level nodes; with node_id they are that node's direct children. Use depth and max_nodes to bound the response; truncated/total report whether more nodes exist. Node fields: nodeId, title, summary?, structure?, tokenCount?, hasChildren, optional children. Call read_section to read text.",
            inputSchema: z.object({
                doc_id: docId,
                node_id: nodeId
                    .optional()
                    .describe(
                        "Optional node id: return the children of this node instead of the document's top-level nodes",
                    ),
                depth: outlineDepth,
                max_nodes: outlineMaxNodes,
            }),
            outputSchema: documentOutlineSchema,
            annotations: READ_ONLY_ANNOTATIONS,
        },
        async ({ doc_id, node_id, depth, max_nodes }) => {
            const outline = await getDocumentOutline(db, doc_id, node_id ?? null, {
                depth,
                maxNodes: max_nodes,
            });
            if (!outline) {
                return toolError(
                    `Document "${doc_id}" not found. Use list_collections and get_collection to find valid document ids.`,
                );
            }
            if (node_id && outline.nodes.length === 0 && !(await nodeExists(db, doc_id, node_id))) {
                return toolError(
                    `Node "${node_id}" not found in document "${doc_id}". Call get_document_outline with only doc_id to list the top-level nodes.`,
                );
            }
            return { structuredContent: outline };
        },
    );

    server.registerTool(
        "read_section",
        {
            title: "Read section",
            description:
                "Read one section: compact metadata, its own Markdown text (bounded by max_chars; textLength/truncated report slicing) and its direct children metadata. Use child node ids with read_section to continue reading.",
            inputSchema: z.object({
                doc_id: docId,
                node_id: nodeId.describe("Node id of the section to read"),
                max_chars: readSectionMaxChars,
            }),
            outputSchema: sectionSchema,
            annotations: READ_ONLY_ANNOTATIONS,
        },
        async ({ doc_id, node_id, max_chars }) => {
            const section = await readSection(db, doc_id, node_id, { maxChars: max_chars });
            if (!section) {
                return toolError(
                    `Section "${node_id}" not found in document "${doc_id}". Use get_document_outline to list node ids or find_in_document to search.`,
                );
            }
            return { structuredContent: section };
        },
    );

    server.registerTool(
        "find_documents",
        {
            title: "Find documents",
            description:
                "Language-aware full-text search for document cards inside one collection. Use this shortcut when you do not know which document covers a topic.",
            inputSchema: z.object({
                collection_id: collectionId.describe("Collection id to search in"),
                query: searchQuery,
                limit: searchLimit,
            }),
            outputSchema: findDocumentsOutputSchema,
            annotations: READ_ONLY_ANNOTATIONS,
        },
        async ({ collection_id, query, limit }) => {
            if (!(await collectionExists(db, collection_id))) {
                return toolError(
                    `Collection "${collection_id}" not found. Use list_collections to see available collection ids.`,
                );
            }
            const documents = await findDocuments(db, collection_id, query, limit);
            return { structuredContent: { documents } };
        },
    );

    server.registerTool(
        "find_in_document",
        {
            title: "Find in document",
            description:
                "Language-aware full-text search for sections inside one document. Returns compact hits with nodeId, title, summary?, snippet (matches marked with **), and path (ancestor titles). Use read_section with a nodeId to read a match.",
            inputSchema: z.object({
                doc_id: docId,
                query: searchQuery,
                limit: searchLimit,
            }),
            outputSchema: findInDocumentOutputSchema,
            annotations: READ_ONLY_ANNOTATIONS,
        },
        async ({ doc_id, query, limit }) => {
            if (!(await documentExists(db, doc_id))) {
                return toolError(
                    `Document "${doc_id}" not found. Use list_collections and get_collection to find valid document ids.`,
                );
            }
            const hits = await findInDocument(db, doc_id, query, limit);
            return { structuredContent: { hits } };
        },
    );

    server.registerTool(
        "find_in_collection",
        {
            title: "Find in collection",
            description:
                "Language-aware full-text search for sections across all documents in a collection. Returns compact hits with docId, docName, nodeId, title, summary?, snippet (matches marked with **), and path (ancestor titles). Use read_section to read a hit.",
            inputSchema: z.object({
                collection_id: collectionId.describe("Collection id to search in"),
                query: searchQuery,
                limit: searchLimit,
            }),
            outputSchema: findInCollectionOutputSchema,
            annotations: READ_ONLY_ANNOTATIONS,
        },
        async ({ collection_id, query, limit }) => {
            if (!(await collectionExists(db, collection_id))) {
                return toolError(
                    `Collection "${collection_id}" not found. Use list_collections to see available collection ids.`,
                );
            }
            const hits = await findInCollection(db, collection_id, query, limit);
            return { structuredContent: { hits } };
        },
    );

    return server;
}
