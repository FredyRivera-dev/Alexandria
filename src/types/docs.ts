import { z } from "zod";

export const cardSchema = z.object({
    name: z.string().describe("Document title"),
    summary: z.string().describe("Document summary in 2 to 4 lines"),
    keywords: z.array(z.string()).describe("Document keywords and aliases"),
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

/** Node metadata returned by outlines. It never includes the node text. */
export type OutlineNode = {
    nodeId: string;
    parentId: string | null;
    position: number;
    depth: number;
    title: string;
    summary: string | null;
    structure: string | null;
    startIndex: number | null;
    endIndex: number | null;
    tokenCount: number | null;
    hasChildren: boolean;
    docName: string;
    docDescription: string;
};

export type DocumentHeader = {
    id: string;
    name: string;
    summary: string;
};

export type DocumentOutline = {
    document: DocumentHeader;
    nodes: OutlineNode[];
};

/** A full section: the node with its text plus its direct children (without text). */
export type Section = OutlineNode & {
    text: string | null;
    children: OutlineNode[];
};

export type SectionRow = Omit<Section, "hasChildren" | "children">;

/** A full-text search hit inside a document. It never includes the node text. */
export type NodeSearchHit = {
    nodeId: string;
    parentId: string | null;
    depth: number;
    title: string;
    summary: string | null;
    tokenCount: number | null;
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
    sourceUri: string;
    sourceHash: string;
    nodes: PublishNode[];
};

/** Section tree node produced by the Markdown structure parser. */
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
