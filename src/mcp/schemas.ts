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
});

export const outlineNodeSchema = z.object({
    nodeId: z.string(),
    parentId: z.string().nullable(),
    position: z.number().int().nonnegative(),
    depth: z.number().int().nonnegative(),
    title: z.string(),
    summary: z.string().nullable(),
    structure: z.string().nullable(),
    startIndex: z.number().int().nonnegative().nullable(),
    endIndex: z.number().int().nonnegative().nullable(),
    tokenCount: z.number().int().nonnegative().nullable(),
    hasChildren: z.boolean(),
    docName: z.string(),
    docDescription: z.string(),
});

export const documentOutlineSchema = z.object({
    document: documentHeaderSchema,
    nodes: z.array(outlineNodeSchema),
});

export const sectionSchema = outlineNodeSchema.extend({
    text: z.string().nullable(),
    children: z.array(outlineNodeSchema),
});

export const nodeSearchHitSchema = z.object({
    nodeId: z.string(),
    parentId: z.string().nullable(),
    depth: z.number().int().nonnegative(),
    title: z.string(),
    summary: z.string().nullable(),
    tokenCount: z.number().int().nonnegative().nullable(),
});

export const findDocumentsOutputSchema = z.object({
    documents: z.array(documentCardSchema),
});

export const findInDocumentOutputSchema = z.object({
    hits: z.array(nodeSearchHitSchema),
});
