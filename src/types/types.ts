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
