-- Migration: language-aware, collection-scoped search + regular node search vectors.
-- Applies to databases created with the previous schema.sql without losing data.
-- Run as the database owner:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_language_and_search.sql
begin;

-- Multi-column GIN indexes combine collection/language scoping with full-text
-- search. This extension is part of the standard Postgres contrib package.
create extension if not exists btree_gin;

-- array_to_string() is STABLE and generated columns require IMMUTABLE expressions.
-- With a fixed separator the result is deterministic, so this wrapper is safe.
create or replace function alexandria_array_to_string(arr text[]) returns text
language sql immutable parallel safe strict
as $$ select array_to_string(arr, ' ') $$;

-- Maps an ISO 639-1 language code (as detected by the indexer's LLM card) to a
-- Postgres text search configuration. Unknown or missing languages fall back to
-- 'simple'. The wrapper is IMMUTABLE so generated columns can call it.
create or replace function alexandria_ts_config(lang text) returns regconfig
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

alter table documents add column if not exists language text not null default 'und';

alter table documents drop column if exists search_vector;
alter table documents add column search_vector tsvector generated always as (
    setweight(to_tsvector(alexandria_ts_config(language), coalesce(name, '')), 'A')
    || setweight(
        to_tsvector(
            alexandria_ts_config(language),
            coalesce(summary, '') || ' ' || alexandria_array_to_string(keywords)
        ),
        'B'
    )
) stored;
create index documents_search_idx on documents using gin (collection_id, language, search_vector);

alter table nodes add column if not exists collection_id text;
alter table nodes add column if not exists language text not null default 'und';
alter table nodes drop column if exists search_vector;
alter table nodes add column search_vector tsvector not null default ''::tsvector;

update nodes n
set
    collection_id = d.collection_id,
    language = d.language,
    search_vector =
        setweight(to_tsvector(alexandria_ts_config(d.language), coalesce(n.title, '')), 'A')
        || setweight(to_tsvector(alexandria_ts_config(d.language), coalesce(n.summary, '')), 'B')
        || to_tsvector(alexandria_ts_config(d.language), coalesce(n."text", ''))
from documents d
where d.id = n.doc_id;

alter table nodes alter column collection_id set not null;
alter table nodes alter column language set not null;

do $$
begin
    if not exists (
        select 1 from pg_constraint where conname = 'nodes_collection_id_fkey'
    ) then
        alter table nodes
            add constraint nodes_collection_id_fkey
            foreign key (collection_id) references collections(id) on delete cascade;
    end if;
end
$$;

create index nodes_search_idx on nodes using gin (collection_id, language, doc_id, search_vector);

commit;
