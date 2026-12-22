-- Read-only role for the MCP server.
--
-- Run once while connected to the application database as a role that can create
-- roles and grant access to the tables (e.g. the database owner or a superuser):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/roles.sql
--
-- Change the password before using this outside local development.
-- On managed Postgres (Neon, Supabase, RDS, ...) create the role from the provider's
-- dashboard and run only the GRANT/ALTER ROLE statements below as the owner.

create role alexandria_reader login password 'change-me';

grant usage on schema public to alexandria_reader;
grant select on collections, documents, nodes to alexandria_reader;
alter role alexandria_reader set default_transaction_read_only = on;
