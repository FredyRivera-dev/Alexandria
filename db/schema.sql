-- Alexandria — Postgres 18 schema
-- Run as the database owner:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
--
-- Two logical roles share this database:
--   * indexer (read/write): owns the tables and uses src/db/write.ts
--   * MCP server (read-only): reads collections, documents and nodes through
--     src/db/read.ts with the role created in db/roles.sql

begin;

-- array_to_string() is STABLE and generated columns require IMMUTABLE expressions.
-- With a fixed separator the result is deterministic, so this wrapper is safe.
create function alexandria_array_to_string(arr text[]) returns text
language sql immutable parallel safe strict
as $$ select array_to_string(arr, ' ') $$;

-- ---------------------------------------------------------------------------
-- collections: level 0. Each collection groups its own documents.
-- ---------------------------------------------------------------------------
create table collections (
    id          text primary key,                 -- stable slug: 'default', 'contracts-2026'
    name        text not null,
    description text,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- documents: card + metadata. A document belongs to exactly one collection.
-- ---------------------------------------------------------------------------
create table documents (
    id            text primary key,               -- stable document slug
    collection_id text not null references collections(id) on delete cascade,
    name          text not null,
    summary       text not null,
    keywords      text[] not null default '{}',
    source_uri    text not null,
    source_hash   text not null,
    created_at    timestamptz not null default now(),
    updated_at    timestamptz not null default now(),
    search_vector tsvector generated always as (
        setweight(to_tsvector('simple', coalesce(name, '')), 'A')
        || setweight(
            to_tsvector('simple', coalesce(summary, '') || ' ' || alexandria_array_to_string(keywords)),
            'B'
        )
    ) stored
);

create index documents_collection_idx on documents (collection_id, name);
create index documents_search_idx on documents using gin (search_vector);

-- ---------------------------------------------------------------------------
-- nodes: section tree of a document.
-- docName/docDescription come from documents (name/summary); they are not duplicated.
-- ---------------------------------------------------------------------------
create table nodes (
    doc_id        text not null references documents(id) on delete cascade,
    node_id       text not null,
    parent_id     text,                           -- null = direct child of the root
    position      integer not null,               -- order among siblings
    depth         integer not null default 0,
    title         text not null,
    summary       text,
    "text"        text,
    structure     text,
    start_index   integer check (start_index >= 0),
    end_index     integer check (end_index >= 0),
    token_count   integer check (token_count >= 0),
    search_vector tsvector generated always as (
        setweight(to_tsvector('simple', coalesce(title, '')), 'A')
        || setweight(to_tsvector('simple', coalesce(summary, '')), 'B')
        || to_tsvector('simple', coalesce("text", ''))
    ) stored,
    primary key (doc_id, node_id),
    foreign key (doc_id, parent_id)
        references nodes (doc_id, node_id)
        on delete cascade
        deferrable initially deferred
);

create index nodes_children_idx on nodes (doc_id, parent_id, position);
create index nodes_search_idx on nodes using gin (search_vector);

-- ---------------------------------------------------------------------------
-- jobs: indexer queue. doc_id has no FK because the document does not exist yet.
-- ---------------------------------------------------------------------------
create table jobs (
    id            bigint generated always as identity primary key,
    collection_id text not null references collections(id) on delete cascade,
    doc_id        text not null,
    source_uri    text not null,
    status        text not null default 'queued'
                  check (status in ('queued', 'running', 'done', 'failed')),
    attempts      integer not null default 0,
    error         text,
    created_at    timestamptz not null default now(),
    started_at    timestamptz,
    finished_at   timestamptz
);

create index jobs_queue_idx on jobs (created_at) where status = 'queued';

commit;
