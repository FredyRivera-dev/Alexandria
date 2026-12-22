import type { SQL } from "bun";
import type {
    CollectionInfo,
    CollectionUpdate,
    Job,
    JobStatus,
    NewCollection,
    NewJob,
    PublishDocumentInput,
} from "./types";

export async function createCollection(db: SQL, input: NewCollection): Promise<CollectionInfo> {
    const [collection] = await db<CollectionInfo[]>`
        insert into collections (id, name, description)
        values (${input.id}, ${input.name}, ${input.description ?? null})
        returning id, name, description
    `;
    if (!collection) {
        throw new Error("Failed to create collection");
    }
    return collection;
}

export async function updateCollection(
    db: SQL,
    collectionId: string,
    changes: CollectionUpdate,
): Promise<CollectionInfo | null> {
    const [collection] = await db<CollectionInfo[]>`
        update collections
        set
            name = coalesce(${changes.name ?? null}, name),
            description = case
                when ${changes.description !== undefined} then ${changes.description ?? null}
                else description
            end,
            updated_at = now()
        where id = ${collectionId}
        returning id, name, description
    `;
    return collection ?? null;
}

export async function deleteCollection(db: SQL, collectionId: string): Promise<boolean> {
    const rows = await db<{ id: string }[]>`
        delete from collections
        where id = ${collectionId}
        returning id
    `;
    return rows.length > 0;
}

type PreparedNode = {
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

function prepareNodes(input: PublishDocumentInput): PreparedNode[] {
    return input.nodes.map((node) => ({
        nodeId: node.nodeId,
        parentId: node.parentId ?? null,
        position: node.position,
        depth: node.depth ?? 0,
        title: node.title,
        summary: node.summary ?? null,
        text: node.text ?? null,
        structure: node.structure ?? null,
        startIndex: node.startIndex ?? null,
        endIndex: node.endIndex ?? null,
        tokenCount: node.tokenCount ?? null,
    }));
}

/**
 * Creates or replaces a document and its whole node tree in one transaction.
 * Readers never see a partially written document: until the transaction commits
 * they see the previous version (or nothing, for a brand-new document).
 */
export async function publishDocument(db: SQL, input: PublishDocumentInput): Promise<void> {
    const nodes = prepareNodes(input);
    const keywords = input.keywords ?? [];

    await db.begin(async (tx) => {
        await tx`
            insert into documents (id, collection_id, name, summary, keywords, source_uri, source_hash)
            values (
                ${input.id},
                ${input.collectionId},
                ${input.name},
                ${input.summary},
                ${tx.array(keywords, "TEXT")},
                ${input.sourceUri},
                ${input.sourceHash}
            )
            on conflict (id) do update set
                collection_id = excluded.collection_id,
                name = excluded.name,
                summary = excluded.summary,
                keywords = excluded.keywords,
                source_uri = excluded.source_uri,
                source_hash = excluded.source_hash,
                updated_at = now()
        `;

        await tx`delete from nodes where doc_id = ${input.id}`;

        if (nodes.length > 0) {
            await tx`
                insert into nodes (
                    doc_id,
                    node_id,
                    parent_id,
                    position,
                    depth,
                    title,
                    summary,
                    "text",
                    structure,
                    start_index,
                    end_index,
                    token_count
                )
                select
                    cast(${input.id} as text),
                    n."nodeId",
                    n."parentId",
                    n.position,
                    n.depth,
                    n.title,
                    n.summary,
                    n."text",
                    n.structure,
                    n."startIndex",
                    n."endIndex",
                    n."tokenCount"
                from jsonb_to_recordset(${JSON.stringify(nodes)}::text::jsonb) as n(
                    "nodeId" text,
                    "parentId" text,
                    position integer,
                    depth integer,
                    title text,
                    summary text,
                    "text" text,
                    structure text,
                    "startIndex" integer,
                    "endIndex" integer,
                    "tokenCount" integer
                )
            `;
        }
    });
}

export async function deleteDocument(db: SQL, documentId: string): Promise<boolean> {
    const rows = await db<{ id: string }[]>`
        delete from documents
        where id = ${documentId}
        returning id
    `;
    return rows.length > 0;
}

type JobRow = {
    id: number | string | bigint;
    collection_id: string;
    doc_id: string;
    source_uri: string;
    status: JobStatus;
    attempts: number;
    error: string | null;
    created_at: Date;
    started_at: Date | null;
    finished_at: Date | null;
};

function mapJob(row: JobRow): Job {
    return {
        id: Number(row.id),
        collectionId: row.collection_id,
        docId: row.doc_id,
        sourceUri: row.source_uri,
        status: row.status,
        attempts: row.attempts,
        error: row.error,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
    };
}

export async function enqueueJob(db: SQL, input: NewJob): Promise<Job> {
    const rows = await db<JobRow[]>`
        insert into jobs (collection_id, doc_id, source_uri)
        values (${input.collectionId}, ${input.docId}, ${input.sourceUri})
        returning *
    `;
    const row = rows[0];
    if (!row) {
        throw new Error("Failed to enqueue job");
    }
    return mapJob(row);
}

/** Claims the oldest queued job. Safe with concurrent workers (FOR UPDATE SKIP LOCKED). */
export async function claimJob(db: SQL): Promise<Job | null> {
    const rows = await db<JobRow[]>`
        update jobs
        set status = 'running', started_at = now(), attempts = attempts + 1
        where id = (
            select id
            from jobs
            where status = 'queued'
            order by created_at, id
            for update skip locked
            limit 1
        )
        returning *
    `;
    const row = rows[0];
    return row ? mapJob(row) : null;
}

export async function completeJob(db: SQL, jobId: number): Promise<Job | null> {
    const rows = await db<JobRow[]>`
        update jobs
        set status = 'done', error = null, finished_at = now()
        where id = ${jobId} and status = 'running'
        returning *
    `;
    const row = rows[0];
    return row ? mapJob(row) : null;
}

export async function failJob(db: SQL, jobId: number, error: string): Promise<Job | null> {
    const rows = await db<JobRow[]>`
        update jobs
        set status = 'failed', error = ${error}, finished_at = now()
        where id = ${jobId} and status = 'running'
        returning *
    `;
    const row = rows[0];
    return row ? mapJob(row) : null;
}
