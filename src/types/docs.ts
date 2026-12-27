import { z } from "zod";

export const cardSchema = z.object({
    name: z.string().describe("Document title"),
    summary: z.string().describe("Document summary in 2 to 4 lines"),
    keywords: z.array(z.string()).describe("Document keywords and aliases"),
    language: z
        .string()
        .describe("Main language of the document as an ISO 639-1 two-letter code, e.g. es, en, fr"),
});
export type Card = z.infer<typeof cardSchema>;

export const collectionSchema = z.object({
    documents: z.array(cardSchema).describe("Document cards in the collection"),
});
export type Collection = z.infer<typeof collectionSchema>;

export const nodeSchema = z.object({
    nodeId: z.string().describe("Unique node id within the document"),
    title: z.string().describe("Section or node title"),
    summary: z.string().optional().describe("Short summary of the node's contents"),
    text: z.string().optional().describe("Original text of the node"),
    structure: z.string().optional().describe("Structural info for the node (heading, section type, etc.)"),
    docName: z.string().optional().describe("Name of the document this node belongs to"),
    docDescription: z.string().optional().describe("Description of the document this node belongs to"),
    startIndex: z.number().int().nonnegative().optional().describe("Start index of the node in the document"),
    endIndex: z.number().int().nonnegative().optional().describe("End index of the node in the document"),
    get nodes(): z.ZodOptional<z.ZodArray<typeof nodeSchema>> {
        return z.array(nodeSchema).optional().describe("Child nodes");
    },
});
export type Node = z.infer<typeof nodeSchema>;

/** A document card: the summary layer shown inside a collection. */
export type DocumentCard = Card & {
    id: string;
};

export type CollectionInfo = {
    id: string;
    name: string;
    description: string | null;
};

export type CollectionDetails = CollectionInfo & {
    documents: DocumentCard[];
};

export type CollectionListItem = CollectionInfo & {
    documentCount: number;
};

/**
 * Compact node metadata used in outlines, section children and search results.
 * Document-level metadata lives only on the document header, never repeated per node.
 * Absent optional fields are omitted from JSON payloads instead of sent as null.
 */
export type OutlineNode = {
    nodeId: string;
    title: string;
    summary?: string;
    structure?: string;
    tokenCount?: number;
    hasChildren: boolean;
};

/** Nested outline node returned by get_document_outline. */
export type OutlineTreeNode = OutlineNode & {
    children?: OutlineTreeNode[];
};

export type DocumentHeader = {
    id: string;
    name: string;
    summary: string;
    language: string;
};

export type DocumentOutline = {
    document: DocumentHeader;
    nodes: OutlineTreeNode[];
    truncated: boolean;
    total: number;
};

/** A full section: the node with its (possibly sliced) text plus direct children metadata. */
export type Section = OutlineNode & {
    text?: string;
    /** Length of the full text before any maxChars slicing. */
    textLength: number;
    /** True when text was sliced to fit maxChars. */
    truncated: boolean;
    children: OutlineNode[];
};

/** A full-text search hit inside a document. Text is represented by a short snippet. */
export type NodeSearchHit = {
    nodeId: string;
    title: string;
    summary?: string;
    structure?: string;
    tokenCount?: number;
    snippet: string;
    path: string[];
};

/** A full-text search hit across the nodes of a collection. */
export type CollectionSearchHit = NodeSearchHit & {
    docId: string;
    docName: string;
};

export type NewCollection = {
    id: string;
    name: string;
    description?: string | null;
};

export type CollectionUpdate = {
    name?: string;
    description?: string | null;
};

export type PublishNode = {
    nodeId: string;
    parentId?: string | null;
    position: number;
    depth?: number;
    title: string;
    summary?: string | null;
    text?: string | null;
    structure?: string | null;
    startIndex?: number | null;
    endIndex?: number | null;
    tokenCount?: number | null;
};

export type PreparedNode = {
    nodeId: string;
    parentId: string | null;
    position: number;
    depth: number;
    title: string;
    summary: string | null;
    text: string | null;
    structure: string | null;
    startIndex: number | null;
    endIndex: number | null;
    tokenCount: number | null;
};

export type PublishDocumentInput = {
    id: string;
    collectionId: string;
    name: string;
    summary: string;
    keywords?: string[];
    language: string;
    sourceUri: string;
    sourceHash: string;
    nodes: PublishNode[];
};

/** Section tree node produced by the document structure pipeline. */
export type SectionNode = {
    nodeId: string;
    title: string;
    summary: string | null;
    text: string | null;
    structure: string;
    startIndex: number;
    endIndex: number;
    tokenCount: number;
    children: SectionNode[];
};
