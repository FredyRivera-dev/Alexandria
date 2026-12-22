import type { Card } from "@/types/types";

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

export type JobStatus = "queued" | "running" | "done" | "failed";

export type Job = {
    id: number;
    collectionId: string;
    docId: string;
    sourceUri: string;
    status: JobStatus;
    attempts: number;
    error: string | null;
    createdAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
};

export type NewJob = {
    collectionId: string;
    docId: string;
    sourceUri: string;
};
