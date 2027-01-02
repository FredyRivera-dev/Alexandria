import type { SQL } from "bun";
import type {
    CollectionInfo,
    CollectionUpdate,
    NewCollection,
    PreparedNode,
    PublishDocumentInput,
} from "@/types/docs";
import type { Job, JobRow, NewJob } from "@/types/indexer";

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
            insert into documents (id, collection_id, name, summary, keywords, language, source_uri, source_hash)
            values (
                ${input.id},
                ${input.collectionId},
                ${input.name},
                ${input.summary},
                ${tx.array(keywords, "TEXT")},
                ${input.language},
                ${input.sourceUri},
                ${input.sourceHash}
            )
            on conflict (id) do update set
                collection_id = excluded.collection_id,
                name = excluded.name,
                summary = excluded.summary,
                keywords = excluded.keywords,
                language = excluded.language,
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
                    collection_id,
                    language,
                    parent_id,
                    position,
                    depth,
                    title,
                    summary,
                    "text",
                    structure,
                    start_index,
                    end_index,
                    token_count,
                    search_vector
                )
                select
                    cast(${input.id} as text),
                    n."nodeId",
                    cast(${input.collectionId} as text),
                    cast(${input.language} as text),
                    n."parentId",
                    n.position,
                    n.depth,
                    n.title,
                    n.summary,
                    n."text",
                    n.structure,
                    n."startIndex",
                    n."endIndex",
                    n."tokenCount",
                    setweight(to_tsvector(alexandria_ts_config(${input.language}), coalesce(n.title, '')), 'A')
                    || setweight(
                        to_tsvector(alexandria_ts_config(${input.language}), coalesce(n.summary, '')),
                        'B'
                    )
                    || to_tsvector(alexandria_ts_config(${input.language}), coalesce(n."text", ''))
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

/**
 * Claims the oldest queued job. Safe with concurrent workers (FOR UPDATE SKIP
 * LOCKED), and never claims a job whose document already has a running job.
 */
export async function claimJob(db: SQL): Promise<Job | null> {
    return await db.begin(async (tx) => {
        while (true) {
            const candidates = await tx<{ id: number; doc_id: string }[]>`
                select j.id, j.doc_id
                from jobs j
                where j.status = 'queued'
                  and not exists (
                      select 1
                      from jobs r
                      where r.doc_id = j.doc_id
                        and r.status = 'running'
                  )
                order by j.created_at, j.id
                limit 1
                for update of j skip locked
            `;
            const candidate = candidates[0];
            if (!candidate) {
                return null;
            }

            // Serialize claims for the same document: another worker may have
            // started a different job for this doc_id while we picked this one.
            await tx`
                select pg_advisory_xact_lock(
                    hashtext('alexandria.jobs.doc_id'),
                    hashtext(cast(${candidate.doc_id} as text))
                )
            `;
            const running = await tx<{ exists: boolean }[]>`
                select exists (
                    select 1
                    from jobs
                    where doc_id = ${candidate.doc_id}
                      and status = 'running'
                ) as exists
            `;
            if (running[0]?.exists) {
                continue;
            }

            const rows = await tx<JobRow[]>`
                update jobs
                set status = 'running', started_at = now(), attempts = attempts + 1
                where id = ${candidate.id}
                returning *
            `;
            const row = rows[0];
            return row ? mapJob(row) : null;
        }
    });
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

export async function getJob(db: SQL, jobId: number): Promise<Job | null> {
    const rows = await db<JobRow[]>`
        select *
        from jobs
        where id = ${jobId}
    `;
    const row = rows[0];
    return row ? mapJob(row) : null;
}

/**
 * Puts a running job back in the queue after a retryable failure.
 * The error is kept on the row so it is visible while the job waits for its next attempt.
 */
export async function requeueJob(db: SQL, jobId: number, error: string | null = null): Promise<Job | null> {
    const rows = await db<JobRow[]>`
        update jobs
        set status = 'queued', error = ${error}, started_at = null, finished_at = null
        where id = ${jobId} and status = 'running'
        returning *
    `;
    const row = rows[0];
    return row ? mapJob(row) : null;
}

/** Puts a failed job back in the queue for a manual retry. */
export async function retryJob(db: SQL, jobId: number): Promise<Job | null> {
    const rows = await db<JobRow[]>`
        update jobs
        set status = 'queued', error = null, started_at = null, finished_at = null
        where id = ${jobId} and status = 'failed'
        returning *
    `;
    const row = rows[0];
    return row ? mapJob(row) : null;
}

/**
 * Returns the source URIs of jobs that still need their staged file
 * (queued, running or failed jobs kept for inspection/retry).
 */
export async function listActiveJobSourceUris(db: SQL, prefix: string): Promise<Set<string>> {
    const rows = await db<{ source_uri: string }[]>`
        select distinct source_uri
        from jobs
        where status in ('queued', 'running', 'failed')
          and source_uri like ${`${prefix}%`}
    `;
    return new Set(Array.from(rows, (row) => row.source_uri));
}

/**
 * Requeues running jobs that started more than `staleAfterMinutes` ago.
 * Pass 0 to requeue every running job (single-worker restart recovery).
 */
export async function requeueStaleJobs(db: SQL, staleAfterMinutes = 10): Promise<Job[]> {
    const minutes = Math.max(0, Math.trunc(staleAfterMinutes));
    const rows = await db<JobRow[]>`
        update jobs
        set status = 'queued', started_at = null, finished_at = null
        where status = 'running'
          and (
              started_at is null
              or started_at <= now() - make_interval(mins => ${minutes}::int)
          )
        returning *
    `;
    return Array.from(rows).map(mapJob);
}
