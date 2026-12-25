import type { SQL } from "bun";
import type {
    CollectionDetails,
    CollectionInfo,
    CollectionListItem,
    DocumentCard,
    DocumentHeader,
    DocumentOutline,
    NodeSearchHit,
    OutlineNode,
    Section,
    SectionRow,
} from "@/types/docs";

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;

function normalizeLimit(limit: number): number {
    if (!Number.isFinite(limit)) {
        return DEFAULT_SEARCH_LIMIT;
    }
    return Math.min(Math.max(Math.trunc(limit), 1), MAX_SEARCH_LIMIT);
}

export async function listCollections(db: SQL): Promise<CollectionListItem[]> {
    const rows = await db<CollectionListItem[]>`
        select
            c.id,
            c.name,
            c.description,
            count(d.id)::int as "documentCount"
        from collections c
        left join documents d on d.collection_id = c.id
        group by c.id
        order by c.name, c.id
    `;
    return Array.from(rows);
}

export async function collectionExists(db: SQL, collectionId: string): Promise<boolean> {
    const rows = await db`select 1 from collections where id = ${collectionId} limit 1`;
    return rows.length > 0;
}

export async function documentExists(db: SQL, docId: string): Promise<boolean> {
    const rows = await db`select 1 from documents where id = ${docId} limit 1`;
    return rows.length > 0;
}

export async function nodeExists(db: SQL, docId: string, nodeId: string): Promise<boolean> {
    const rows = await db`select 1 from nodes where doc_id = ${docId} and node_id = ${nodeId} limit 1`;
    return rows.length > 0;
}

export async function getCollection(db: SQL, collectionId: string): Promise<CollectionDetails | null> {
    const [collection] = await db<CollectionInfo[]>`
        select id, name, description
        from collections
        where id = ${collectionId}
    `;
    if (!collection) {
        return null;
    }

    const rows = await db<DocumentCard[]>`
        select id, name, summary, keywords
        from documents
        where collection_id = ${collectionId}
        order by name, id
    `;
    const documents = Array.from(rows);

    return { ...collection, documents };
}

export async function findDocuments(
    db: SQL,
    collectionId: string,
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
): Promise<DocumentCard[]> {
    const rows = await db<DocumentCard[]>`
        select d.id, d.name, d.summary, d.keywords
        from documents d, websearch_to_tsquery('simple', ${query}) q
        where d.collection_id = ${collectionId}
          and d.search_vector @@ q
        order by ts_rank_cd(d.search_vector, q) desc, d.name
        limit ${normalizeLimit(limit)}
    `;
    return Array.from(rows);
}

async function listChildren(db: SQL, docId: string, parentId: string | null): Promise<OutlineNode[]> {
    const rows = await db<OutlineNode[]>`
        select
            n.node_id as "nodeId",
            n.parent_id as "parentId",
            n.position,
            n.depth,
            n.title,
            n.summary,
            n.structure,
            n.start_index as "startIndex",
            n.end_index as "endIndex",
            n.token_count as "tokenCount",
            exists (
                select 1
                from nodes c
                where c.doc_id = n.doc_id
                  and c.parent_id = n.node_id
            ) as "hasChildren",
            d.name as "docName",
            d.summary as "docDescription"
        from nodes n
        join documents d on d.id = n.doc_id
        where n.doc_id = ${docId}
          and n.parent_id is not distinct from cast(${parentId} as text)
        order by n.position, n.node_id
    `;
    return Array.from(rows);
}

/**
 * Returns the document header plus its outline:
 * top-level nodes when nodeId is null, or the children of nodeId otherwise.
 */
export async function getDocumentOutline(
    db: SQL,
    docId: string,
    nodeId: string | null = null,
): Promise<DocumentOutline | null> {
    const [document] = await db<DocumentHeader[]>`
        select id, name, summary
        from documents
        where id = ${docId}
    `;
    if (!document) {
        return null;
    }

    const nodes = await listChildren(db, docId, nodeId);
    return { document, nodes };
}

/** Returns a section with its own text and its direct children (metadata only). */
export async function readSection(db: SQL, docId: string, nodeId: string): Promise<Section | null> {
    const [node] = await db<SectionRow[]>`
        select
            n.node_id as "nodeId",
            n.parent_id as "parentId",
            n.position,
            n.depth,
            n.title,
            n.summary,
            n."text",
            n.structure,
            n.start_index as "startIndex",
            n.end_index as "endIndex",
            n.token_count as "tokenCount",
            d.name as "docName",
            d.summary as "docDescription"
        from nodes n
        join documents d on d.id = n.doc_id
        where n.doc_id = ${docId}
          and n.node_id = ${nodeId}
    `;
    if (!node) {
        return null;
    }

    const children = await listChildren(db, docId, nodeId);
    return { ...node, hasChildren: children.length > 0, children };
}

export async function findInDocument(
    db: SQL,
    docId: string,
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
): Promise<NodeSearchHit[]> {
    const rows = await db<NodeSearchHit[]>`
        select
            n.node_id as "nodeId",
            n.parent_id as "parentId",
            n.depth,
            n.title,
            n.summary,
            n.token_count as "tokenCount"
        from nodes n, websearch_to_tsquery('simple', ${query}) q
        where n.doc_id = ${docId}
          and n.search_vector @@ q
        order by ts_rank_cd(n.search_vector, q) desc, n.position
        limit ${normalizeLimit(limit)}
    `;
    return Array.from(rows);
}
