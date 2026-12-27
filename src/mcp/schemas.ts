import { z } from "zod";

export const collectionInfoSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
});

export const collectionListItemSchema = collectionInfoSchema.extend({
    documentCount: z.number().int().nonnegative(),
});

export const documentCardSchema = z.object({
    id: z.string(),
    name: z.string(),
    summary: z.string(),
    keywords: z.array(z.string()),
    language: z.string(),
});

export const collectionDetailsSchema = collectionInfoSchema.extend({
    documents: z.array(documentCardSchema),
});

export const listCollectionsOutputSchema = z.object({
    collections: z.array(collectionListItemSchema),
});

export const documentHeaderSchema = z.object({
    id: z.string(),
    name: z.string(),
    summary: z.string(),
    language: z.string(),
});

export const outlineNodeSchema = z.object({
    nodeId: z.string(),
    title: z.string(),
    summary: z.string().optional(),
    structure: z.string().optional(),
    tokenCount: z.number().int().nonnegative().optional(),
    hasChildren: z.boolean(),
});

export const outlineTreeNodeSchema = outlineNodeSchema.extend({
    get children(): z.ZodOptional<z.ZodArray<typeof outlineTreeNodeSchema>> {
        return z.array(outlineTreeNodeSchema).optional();
    },
});

export const documentOutlineSchema = z.object({
    document: documentHeaderSchema,
    nodes: z.array(outlineTreeNodeSchema),
    truncated: z.boolean(),
    total: z.number().int().nonnegative(),
});

export const sectionSchema = outlineNodeSchema.extend({
    text: z.string().optional(),
    textLength: z.number().int().nonnegative(),
    truncated: z.boolean(),
    children: z.array(outlineNodeSchema),
});

export const nodeSearchHitSchema = z.object({
    nodeId: z.string(),
    title: z.string(),
    summary: z.string().optional(),
    structure: z.string().optional(),
    tokenCount: z.number().int().nonnegative().optional(),
    snippet: z.string(),
    path: z.array(z.string()),
});

export const collectionSearchHitSchema = nodeSearchHitSchema.extend({
    docId: z.string(),
    docName: z.string(),
});

export const findDocumentsOutputSchema = z.object({
    documents: z.array(documentCardSchema),
});

export const findInDocumentOutputSchema = z.object({
    hits: z.array(nodeSearchHitSchema),
});

export const findInCollectionOutputSchema = z.object({
    hits: z.array(collectionSearchHitSchema),
});
