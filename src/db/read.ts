import type { SQL } from "bun";
import type {
    CollectionDetails,
    CollectionInfo,
    CollectionListItem,
    CollectionSearchHit,
    DocumentCard,
    DocumentHeader,
    DocumentOutline,
    NodeSearchHit,
    OutlineNode,
    OutlineTreeNode,
    Section,
} from "@/types/docs";

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;

const DEFAULT_OUTLINE_DEPTH = 1;
const MIN_OUTLINE_DEPTH = 1;
const MAX_OUTLINE_DEPTH = 5;
const DEFAULT_OUTLINE_MAX_NODES = 150;
const MIN_OUTLINE_MAX_NODES = 1;
const MAX_OUTLINE_MAX_NODES = 500;

export const DEFAULT_READ_SECTION_MAX_CHARS = 12000;
const MIN_READ_SECTION_MAX_CHARS = 200;
const MAX_READ_SECTION_MAX_CHARS = 50000;

const SNIPPET_OPTIONS = "StartSel=**, StopSel=**, MaxWords=30, MinWords=10, MaxFragments=1";

function normalizeLimit(limit: number): number {
    if (!Number.isFinite(limit)) {
        return DEFAULT_SEARCH_LIMIT;
    }
    return Math.min(Math.max(Math.trunc(limit), 1), MAX_SEARCH_LIMIT);
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) {
        return fallback;
    }
    return Math.min(Math.max(Math.trunc(value), min), max);
}

export type OutlineQueryOptions = {
    /** Number of tree levels to include (1 = only the requested sibling list). */
    depth?: number;
    /** Maximum number of nodes to include across all returned levels. */
    maxNodes?: number;
};

export type ReadSectionOptions = {
    maxChars?: number;
};

type NodeMetaRow = {
    nodeId: string;
    parentId: string | null;
    position: number;
    title: string;
    summary: string | null;
    structure: string | null;
    tokenCount: number | null;
    hasChildren?: boolean;
};

type NodeSearchRow = {
    nodeId: string;
    title: string;
    summary: string | null;
    structure: string | null;
    tokenCount: number | null;
    snippet: string | null;
    path: string[] | null;
};

type CollectionSearchRow = NodeSearchRow & {
    docId: string;
    docName: string;
};

type SectionRow = {
    nodeId: string;
    title: string;
    summary: string | null;
    structure: string | null;
    text: string | null;
    tokenCount: number | null;
    hasChildren: boolean;
};

function toOutlineNode(row: NodeMetaRow, hasChildren: boolean): OutlineNode {
    const node: OutlineNode = { nodeId: row.nodeId, title: row.title, hasChildren };
    if (row.summary?.trim()) {
        node.summary = row.summary;
    }
    if (row.structure?.trim()) {
        node.structure = row.structure;
    }
    if (row.tokenCount !== null) {
        node.tokenCount = row.tokenCount;
    }
    return node;
}

function toSearchHit(row: NodeSearchRow): NodeSearchHit {
    const hit: NodeSearchHit = {
        nodeId: row.nodeId,
        title: row.title,
        snippet: row.snippet ?? "",
        path: row.path ?? [],
    };
    if (row.summary?.trim()) {
        hit.summary = row.summary;
    }
    if (row.structure?.trim()) {
        hit.structure = row.structure;
    }
    if (row.tokenCount !== null) {
        hit.tokenCount = row.tokenCount;
    }
    return hit;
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
        select id, name, summary, keywords, language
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
    const maxRows = normalizeLimit(limit);
    const rows = await db<DocumentCard[]>`
        with languages as (
            select distinct language
            from documents
            where collection_id = ${collectionId}
        ),
        candidates as (
            select d.id, d.name, d.summary, d.keywords, d.language, d.rank
            from languages l
            cross join lateral (
                select websearch_to_tsquery(alexandria_ts_config(l.language), ${query}) as q
            ) q
            cross join lateral (
                select
                    m.id,
                    m.name,
                    m.summary,
                    m.keywords,
                    m.language,
                    ts_rank_cd(m.search_vector, q.q) as rank
                from documents m
                where m.collection_id = ${collectionId}
                  and m.language = l.language
                  and m.search_vector @@ q.q
                order by ts_rank_cd(m.search_vector, q.q) desc, m.name
                limit ${maxRows}
            ) d
        )
        select id, name, summary, keywords, language
        from candidates
        order by rank desc, name
        limit ${maxRows}
    `;
    return Array.from(rows);
}

/**
 * Returns the document header plus a bounded subtree of its outline.
 * Without nodeId the roots are the document's top-level nodes; with nodeId
 * they are that node's direct children. `depth` controls how many levels are
 * returned and `maxNodes` caps the total number of nodes. `total` is the full
 * size of the selected subtree and `truncated` is true when not all of it is
 * included.
 */
export async function getDocumentOutline(
    db: SQL,
    docId: string,
    nodeId: string | null = null,
    options: OutlineQueryOptions = {},
): Promise<DocumentOutline | null> {
    const [document] = await db<DocumentHeader[]>`
        select id, name, summary, language
        from documents
        where id = ${docId}
    `;
    if (!document) {
        return null;
    }

    const rows = Array.from(
        await db<NodeMetaRow[]>`
            select
                n.node_id as "nodeId",
                n.parent_id as "parentId",
                n.position,
                n.title,
                n.summary,
                n.structure,
                n.token_count as "tokenCount"
            from nodes n
            where n.doc_id = ${docId}
            order by n.position, n.node_id
        `,
    );

    const childrenByParent = new Map<string | null, NodeMetaRow[]>();
    const knownNodes = new Set<string>();
    for (const row of rows) {
        knownNodes.add(row.nodeId);
        const list = childrenByParent.get(row.parentId) ?? [];
        list.push(row);
        childrenByParent.set(row.parentId, list);
    }
    for (const list of childrenByParent.values()) {
        list.sort((a, b) => a.position - b.position || a.nodeId.localeCompare(b.nodeId));
    }

    if (nodeId && !knownNodes.has(nodeId)) {
        return { document, nodes: [], truncated: false, total: 0 };
    }

    const roots = nodeId === null ? (childrenByParent.get(null) ?? []) : (childrenByParent.get(nodeId) ?? []);

    let total = 0;
    const stack = [...roots];
    while (stack.length > 0) {
        const current = stack.pop()!;
        total += 1;
        const children = childrenByParent.get(current.nodeId);
        if (children && children.length > 0) {
            stack.push(...children);
        }
    }

    const depth = clampInteger(options.depth, DEFAULT_OUTLINE_DEPTH, MIN_OUTLINE_DEPTH, MAX_OUTLINE_DEPTH);
    const maxNodes = clampInteger(
        options.maxNodes,
        DEFAULT_OUTLINE_MAX_NODES,
        MIN_OUTLINE_MAX_NODES,
        MAX_OUTLINE_MAX_NODES,
    );
    let remaining = maxNodes;
    let included = 0;

    const build = (list: NodeMetaRow[], level: number): OutlineTreeNode[] => {
        const result: OutlineTreeNode[] = [];
        for (const row of list) {
            if (remaining <= 0) {
                break;
            }
            remaining -= 1;
            included += 1;
            const children = childrenByParent.get(row.nodeId) ?? [];
            const node: OutlineTreeNode = toOutlineNode(row, children.length > 0);
            if (children.length > 0 && level < depth && remaining > 0) {
                const nested = build(children, level + 1);
                if (nested.length > 0) {
                    node.children = nested;
                }
            }
            result.push(node);
        }
        return result;
    };

    const nodes = build(roots, 1);
    return {
        document,
        nodes,
        truncated: included < total,
        total,
    };
}

/** Returns a section with its own text (bounded by maxChars) and direct children metadata. */
export async function readSection(
    db: SQL,
    docId: string,
    nodeId: string,
    options: ReadSectionOptions = {},
): Promise<Section | null> {
    const [node] = await db<SectionRow[]>`
        select
            n.node_id as "nodeId",
            n.title,
            n.summary,
            n.structure,
            n."text",
            n.token_count as "tokenCount",
            exists (
                select 1 from nodes c
                where c.doc_id = n.doc_id and c.parent_id = n.node_id
            ) as "hasChildren"
        from nodes n
        where n.doc_id = ${docId}
          and n.node_id = ${nodeId}
    `;
    if (!node) {
        return null;
    }

    const childRows = await db<NodeMetaRow[]>`
        select
            c.node_id as "nodeId",
            c.parent_id as "parentId",
            c.position,
            c.title,
            c.summary,
            c.structure,
            c.token_count as "tokenCount",
            exists (
                select 1 from nodes g
                where g.doc_id = c.doc_id and g.parent_id = c.node_id
            ) as "hasChildren"
        from nodes c
        where c.doc_id = ${docId}
          and c.parent_id = ${nodeId}
        order by c.position, c.node_id
    `;
    const children = Array.from(childRows).map((row) =>
        toOutlineNode(row, Boolean(row.hasChildren)),
    );

    const maxChars = clampInteger(
        options.maxChars,
        DEFAULT_READ_SECTION_MAX_CHARS,
        MIN_READ_SECTION_MAX_CHARS,
        MAX_READ_SECTION_MAX_CHARS,
    );
    const fullText = node.text ?? "";
    const truncated = fullText.length > maxChars;
    const meta = toOutlineNode(
        {
            nodeId: node.nodeId,
            parentId: null,
            position: 0,
            title: node.title,
            summary: node.summary,
            structure: node.structure,
            tokenCount: node.tokenCount,
        },
        node.hasChildren,
    );
    const section: Section = {
        ...meta,
        textLength: fullText.length,
        truncated,
        children,
    };
    if (fullText.length > 0) {
        section.text = truncated ? fullText.slice(0, maxChars) : fullText;
    }
    return section;
}

export async function findInDocument(
    db: SQL,
    docId: string,
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
): Promise<NodeSearchHit[]> {
    const rows = await db<NodeSearchRow[]>`
        with recursive
        matches as (
            select
                n.node_id,
                n.parent_id,
                n.position,
                n.title,
                n.summary,
                n.structure,
                n.token_count,
                ts_rank_cd(n.search_vector, q.q) as rank,
                ts_headline(
                    alexandria_ts_config(d.language),
                    coalesce(nullif(n."text", ''), nullif(n.summary, ''), n.title),
                    q.q,
                    ${SNIPPET_OPTIONS}
                ) as snippet
            from nodes n
            join documents d on d.id = n.doc_id
            cross join lateral (
                select websearch_to_tsquery(alexandria_ts_config(d.language), ${query}) as q
            ) q
            where n.doc_id = ${docId}
              and n.search_vector @@ q.q
            order by rank desc, n.position
            limit ${normalizeLimit(limit)}
        ),
        ancestors as (
            select m.node_id as hit_id, p.node_id, p.parent_id, p.title, 0 as ordinal
            from matches m
            join nodes p on p.doc_id = ${docId} and p.node_id = m.parent_id
            union all
            select a.hit_id, p.node_id, p.parent_id, p.title, a.ordinal + 1
            from ancestors a
            join nodes p on p.doc_id = ${docId} and p.node_id = a.parent_id
        ),
        paths as (
            select hit_id, array_agg(title order by ordinal desc) as path
            from ancestors
            group by hit_id
        )
        select
            m.node_id as "nodeId",
            m.title,
            m.summary,
            m.structure,
            m.token_count as "tokenCount",
            m.snippet,
            coalesce(p.path, '{}'::text[]) as path
        from matches m
        left join paths p on p.hit_id = m.node_id
        order by m.rank desc, m.position
    `;
    return Array.from(rows).map(toSearchHit);
}

export async function findInCollection(
    db: SQL,
    collectionId: string,
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
): Promise<CollectionSearchHit[]> {
    const maxRows = normalizeLimit(limit);
    const rows = await db<CollectionSearchRow[]>`
        with recursive
        languages as (
            select distinct language
            from documents
            where collection_id = ${collectionId}
        ),
        candidates as (
            select
                n.doc_id,
                n.node_id,
                n.parent_id,
                n.position,
                n.title,
                n.summary,
                n.structure,
                n.token_count,
                n.rank,
                l.language
            from languages l
            cross join lateral (
                select websearch_to_tsquery(alexandria_ts_config(l.language), ${query}) as q
            ) q
            cross join lateral (
                select
                    m.doc_id,
                    m.node_id,
                    m.parent_id,
                    m.position,
                    m.title,
                    m.summary,
                    m.structure,
                    m.token_count,
                    ts_rank_cd(m.search_vector, q.q) as rank
                from nodes m
                where m.collection_id = ${collectionId}
                  and m.language = l.language
                  and m.search_vector @@ q.q
                order by ts_rank_cd(m.search_vector, q.q) desc, m.position
                limit ${maxRows}
            ) n
        ),
        matches as (
            select
                c.doc_id,
                d.name as doc_name,
                c.node_id,
                c.parent_id,
                c.position,
                c.title,
                c.summary,
                c.structure,
                c.token_count,
                c.rank,
                c.language
            from candidates c
            join documents d on d.id = c.doc_id
            order by c.rank desc, d.name, c.position
            limit ${maxRows}
        ),
        ancestors as (
            select m.doc_id, m.node_id as hit_id, p.node_id, p.parent_id, p.title, 0 as ordinal
            from matches m
            join nodes p on p.doc_id = m.doc_id and p.node_id = m.parent_id
            union all
            select a.doc_id, a.hit_id, p.node_id, p.parent_id, p.title, a.ordinal + 1
            from ancestors a
            join nodes p on p.doc_id = a.doc_id and p.node_id = a.parent_id
        ),
        paths as (
            select doc_id, hit_id, array_agg(title order by ordinal desc) as path
            from ancestors
            group by doc_id, hit_id
        )
        select
            m.doc_id as "docId",
            m.doc_name as "docName",
            m.node_id as "nodeId",
            m.title,
            m.summary,
            m.structure,
            m.token_count as "tokenCount",
            ts_headline(
                alexandria_ts_config(m.language),
                coalesce(nullif(n."text", ''), nullif(m.summary, ''), m.title),
                websearch_to_tsquery(alexandria_ts_config(m.language), ${query}),
                ${SNIPPET_OPTIONS}
            ) as snippet,
            coalesce(p.path, '{}'::text[]) as path
        from matches m
        join nodes n on n.doc_id = m.doc_id and n.node_id = m.node_id
        left join paths p on p.doc_id = m.doc_id and p.hit_id = m.node_id
        order by m.rank desc, m.doc_name, m.position
    `;
    return Array.from(rows).map((row) => ({
        ...toSearchHit(row),
        docId: row.docId,
        docName: row.docName,
    }));
}
