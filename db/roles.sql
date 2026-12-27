-- Read-only role for the MCP server.
--
-- Run once while connected to the application database as a role that can create
-- roles and grant access to the tables (e.g. the database owner or a superuser):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/roles.sql
--
-- Change the password before using this outside local development.
-- On managed Postgres (Neon, Supabase, RDS, ...) create the role from the provider's
-- dashboard and run only the GRANT/ALTER ROLE statements below as the owner.

do $$
begin
    if not exists (select 1 from pg_roles where rolname = 'alexandria_reader') then
        create role alexandria_reader login password 'change-me';
    end if;
end
$$;

grant usage on schema public to alexandria_reader;
grant select on collections, documents, nodes to alexandria_reader;
grant execute on function alexandria_ts_config(text) to alexandria_reader;
alter role alexandria_reader set default_transaction_read_only = on;
