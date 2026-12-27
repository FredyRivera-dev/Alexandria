-- Alexandria — Postgres 18 schema
-- Run as the database owner:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
--
-- Two logical roles share this database:
--   * indexer (read/write): owns the tables and uses src/db/write.ts
--   * MCP server (read-only): reads collections, documents and nodes through
--     src/db/read.ts with the role created in db/roles.sql

begin;

-- Multi-column GIN indexes combine collection/language scoping with full-text
-- search so collection-wide queries do not scan every node.
create extension if not exists btree_gin;

-- array_to_string() is STABLE and generated columns require IMMUTABLE expressions.
-- With a fixed separator the result is deterministic, so this wrapper is safe.
create function alexandria_array_to_string(arr text[]) returns text
language sql immutable parallel safe strict
as $$ select array_to_string(arr, ' ') $$;

-- Maps an ISO 639-1 language code (as detected by the indexer's LLM card) to a
-- Postgres text search configuration. Unknown or missing languages fall back to
-- 'simple'. The wrapper is IMMUTABLE so generated columns can call it.
create function alexandria_ts_config(lang text) returns regconfig
language sql immutable parallel safe strict
as $$
    select case lower(split_part(coalesce(lang, 'und'), '-', 1))
        when 'ar' then 'arabic'::regconfig
        when 'ca' then 'catalan'::regconfig
        when 'da' then 'danish'::regconfig
        when 'de' then 'german'::regconfig
        when 'el' then 'greek'::regconfig
        when 'en' then 'english'::regconfig
        when 'es' then 'spanish'::regconfig
        when 'et' then 'estonian'::regconfig
        when 'eu' then 'basque'::regconfig
        when 'fi' then 'finnish'::regconfig
        when 'fr' then 'french'::regconfig
        when 'ga' then 'irish'::regconfig
        when 'hi' then 'hindi'::regconfig
        when 'hu' then 'hungarian'::regconfig
        when 'hy' then 'armenian'::regconfig
        when 'id' then 'indonesian'::regconfig
        when 'it' then 'italian'::regconfig
        when 'lt' then 'lithuanian'::regconfig
        when 'ne' then 'nepali'::regconfig
        when 'nl' then 'dutch'::regconfig
        when 'no' then 'norwegian'::regconfig
        when 'nb' then 'norwegian'::regconfig
        when 'nn' then 'norwegian'::regconfig
        when 'pt' then 'portuguese'::regconfig
        when 'ro' then 'romanian'::regconfig
        when 'ru' then 'russian'::regconfig
        when 'sr' then 'serbian'::regconfig
        when 'sv' then 'swedish'::regconfig
        when 'ta' then 'tamil'::regconfig
        when 'tr' then 'turkish'::regconfig
        when 'yi' then 'yiddish'::regconfig
        else 'simple'::regconfig
    end
$$;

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
    language      text not null default 'und',    -- ISO 639-1 code detected by the LLM card
    source_uri    text not null,
    source_hash   text not null,
    created_at    timestamptz not null default now(),
    updated_at    timestamptz not null default now(),
    search_vector tsvector generated always as (
        setweight(to_tsvector(alexandria_ts_config(language), coalesce(name, '')), 'A')
        || setweight(
            to_tsvector(
                alexandria_ts_config(language),
                coalesce(summary, '') || ' ' || alexandria_array_to_string(keywords)
            ),
            'B'
        )
    ) stored
);

create index documents_collection_idx on documents (collection_id, name);
create index documents_search_idx on documents using gin (collection_id, language, search_vector);

-- ---------------------------------------------------------------------------
-- nodes: section tree of a document.
-- docName/docDescription come from documents (name/summary); they are not duplicated.
-- The search vector is computed by the indexer at publish time because it depends
-- on the document language stored in documents, which generated columns cannot read.
-- ---------------------------------------------------------------------------
create table nodes (
    doc_id        text not null references documents(id) on delete cascade,
    node_id       text not null,
    collection_id text not null references collections(id) on delete cascade,
    language      text not null default 'und',    -- copied from the owning document for scoped search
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
    search_vector tsvector not null default ''::tsvector,
    primary key (doc_id, node_id),
    foreign key (doc_id, parent_id)
        references nodes (doc_id, node_id)
        on delete cascade
        deferrable initially deferred
);

create index nodes_children_idx on nodes (doc_id, parent_id, position);
create index nodes_search_idx on nodes using gin (collection_id, language, doc_id, search_vector);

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
