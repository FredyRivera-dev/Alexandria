# Alexandria MCP Server

Alexandria exposes its document tree to AI clients through a standalone
[Model Context Protocol](https://modelcontextprotocol.io) server over Streamable HTTP.
It uses `@modelcontextprotocol/server` v2 (`McpServer` + `createMcpHandler`).

The MCP server is **independent from the indexer HTTP API**:

- It runs in its own process with its own CLI command (`alexandria mcp up`) and port.
- It connects with the read-only Postgres role (`READER_DATABASE_URL`), never the
  indexer owner connection.
- It does not require the indexer to be running; it only reads committed rows from
  `collections`, `documents` and `nodes`.

There are no embeddings: navigation follows the document card → outline → section
tree, with compact full-text search shortcuts.

```
list_collections
  └─ get_collection(collection_id)                    → document cards (incl. language)
       ├─ get_document_outline(doc_id[, node_id],
       │                       depth?, max_nodes?)    → bounded outline subtree
       │    └─ read_section(doc_id, node_id,
       │                    max_chars?)               → text slice + direct children
       └─ find_in_document(doc_id, query, limit?)     → matching sections in a document
  find_in_collection(collection_id, query, limit?)    → matching sections in a collection
  find_documents(collection_id, query, limit?)        → matching document cards
```

Responses are intentionally compact for agent context windows: document metadata
(`id`, `name`, `summary`, `language`) appears only on the document header, nodes
omit redundant document metadata and null optional fields, outlines are bounded by
depth and node count, section text is bounded by characters, and search results
carry short snippets with ancestor paths instead of full text.

## Running

```sh
bun run db:up                                  # dev Postgres; applies db/schema.sql + db/roles.sql
bun run src/index.ts mcp up                    # or: bun run start-mcp
```

Existing databases created before language-aware search need the migration and the
updated role grant once (as the database owner):

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_language_and_search.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/roles.sql
```

Link the CLI once with `bun link` to use `alexandria` directly:

```sh
alexandria mcp up
alexandria mcp up --reader-database-url postgres://alexandria_reader:change-me@127.0.0.1:5432/alexandria --port 3002
```

CLI flags override environment variables (and `.env`):

| Flag | Env fallback | Default | Description |
| ---- | ------------ | ------- | ----------- |
| `--reader-database-url <url>` | `READER_DATABASE_URL` | — (required) | Postgres read-only connection string. |
| `--port <port>` | `MCP_PORT` | `3002` | HTTP port. |
| `--host <host>` | `MCP_HOST` | `127.0.0.1` | Bind address. |
| `--auth-enabled` | `MCP_AUTH_ENABLED` | `false` | Require `Authorization: Bearer <key>` on every `/mcp` request. |
| `--auth-key <key>` | `MCP_API_KEY` | unset | Incoming API key accepted when auth is enabled. Required when auth is enabled. |
| `-h`, `--help` | | | Show the options for the command. |

The server stops cleanly on `Ctrl+C` (`SIGINT`/`SIGTERM`).

Other scripts: `bun run dev-mcp` (CLI in watch mode), `bun run dev-server-mcp`
(runs `src/mcp/index.ts` directly).

## HTTP endpoint

Base URL defaults to `http://127.0.0.1:3002`; the MCP endpoint is `/mcp`
(Streamable HTTP, stateless per-request server instances). The server identifies
itself as `alexandria` version `1.2.0`.

```sh
curl -s -X POST http://127.0.0.1:3002/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Call a tool:

```sh
curl -s -X POST http://127.0.0.1:3002/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_collections","arguments":{}}}'
```

The handler speaks both the 2026-07-28 per-request protocol and the stateless
2025-era Streamable HTTP fallback, so current and older MCP clients work without
session state.

### Authentication

API-key authentication is optional and disabled by default. Start the MCP server
with `--auth-enabled` (or set `MCP_AUTH_ENABLED=true`) and provide a key through
`--auth-key <key>` or `MCP_API_KEY`. When enabled:

- Every HTTP request to `/mcp` must carry `Authorization: Bearer <key>`,
  including `initialize`/`tools/list`/`tools/call` POSTs and any GET/DELETE
  requests. MCP auth is transport-level and applies per HTTP request; there is
  no separate API-key handshake or session credential.
- Missing, malformed or incorrect keys return `401 Unauthorized` with an
  MCP/OAuth-style `WWW-Authenticate: Bearer error="invalid_token", ...`
  challenge and JSON body `{"error":"invalid_token","error_description":...}`.
- The server does not advertise OAuth protected-resource metadata or issue
  tokens. Clients must be configured with the static header and OAuth disabled
  (for example OpenCode `oauth: false` + `headers`, or AI SDK `headers`).
- Startup fails immediately if auth is enabled without a non-empty key, or if
  the key contains whitespace/control characters.
- Keys are compared in constant time and never logged.

Authenticated curl example:

```sh
curl -s -X POST http://127.0.0.1:3002/mcp \
  -H "Authorization: Bearer $MCP_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Auth is separate from `Host`/`Origin` validation and is transport-level only;
use TLS or a local/private network when exposing `/mcp` remotely.

### Host and Origin validation

`createMcpHandler` does not validate `Host` or `Origin`, so the server places
`hostHeaderValidationResponse` and `originValidationResponse` in front of it.
This prevents DNS rebinding when bound to localhost. These checks run before the
API-key gate, so a disallowed `Host` or `Origin` is rejected with `403` even when
auth is enabled.

By default the allowlists are `localhost`, `127.0.0.1` and `[::1]`. A request without
an `Origin` header always passes, so non-browser MCP clients are unaffected. When
binding to another interface (for example `MCP_HOST=0.0.0.0`), set the public
hostnames:

```sh
MCP_HOST=0.0.0.0 MCP_ALLOWED_HOSTS=alexandria.example.com \
  MCP_ALLOWED_ORIGINS=alexandria.example.com \
  bun run src/index.ts mcp up
```

## Tools

All seven tools are read-only (`annotations.readOnlyHint: true`), return structured
content validated by a Zod output schema plus its JSON text rendering, and report
recoverable failures as `isError: true` results whose `content[0].text` explains the
fix (for example, a missing collection, document or node id).

| Tool | Input | Returns |
| ---- | ----- | ------- |
| `list_collections` | none | `{ collections: CollectionListItem[] }` |
| `get_collection` | `collection_id` | `CollectionDetails` (metadata + document cards with `language`) |
| `get_document_outline` | `doc_id`, optional `node_id`, optional `depth` (1–5, default 1), optional `max_nodes` (1–500, default 150) | `{ document, nodes, truncated, total }` |
| `read_section` | `doc_id`, `node_id`, optional `max_chars` (200–50000, default 12000) | `Section` (own text slice + direct children metadata) |
| `find_documents` | `collection_id`, `query`, optional `limit` (1–50, default 10) | `{ documents: DocumentCard[] }` |
| `find_in_document` | `doc_id`, `query`, optional `limit` (1–50, default 10) | `{ hits: NodeSearchHit[] }` |
| `find_in_collection` | `collection_id`, `query`, optional `limit` (1–50, default 10) | `{ hits: CollectionSearchHit[] }` |

Shared compact shapes:

```text
OutlineNode       { nodeId, title, summary?, structure?, tokenCount?, hasChildren }
OutlineTreeNode   OutlineNode + { children?: OutlineTreeNode[] }
DocumentHeader    { id, name, summary, language }
NodeSearchHit     { nodeId, title, summary?, structure?, tokenCount?, snippet, path }
CollectionSearchHit NodeSearchHit + { docId, docName }
```

Optional fields with no value are omitted from JSON instead of being sent as `null`.

### `list_collections`

Lists collections sorted by name with their description and document count. Use it
first to discover collection ids.

```json
{
  "collections": [
    {
      "id": "contracts-2026",
      "name": "Contracts 2026",
      "description": "Signed vendor and customer agreements.",
      "documentCount": 12
    }
  ]
}
```

### `get_collection`

Returns a collection with its document cards sorted by name. Each card is the
LLM-generated catalog layer: `id`, `name`, `summary`, `keywords` and the detected
`language` (ISO 639-1 code, or `und` when unknown).

```json
{
  "id": "contracts-2026",
  "name": "Contracts 2026",
  "description": "Signed vendor and customer agreements.",
  "documents": [
    {
      "id": "vendor-agreement",
      "name": "Vendor Agreement",
      "summary": "Master services agreement with Acme Corp.",
      "keywords": ["acme", "msa", "services"],
      "language": "en"
    }
  ]
}
```

### `get_document_outline`

Returns the compact document header (`id`, `name`, `summary`, `language`) and a
bounded outline subtree (`nodes`, `truncated`, `total`). Node metadata never includes
text.

- Without `node_id`, `nodes` are the document's top-level nodes.
- With `node_id`, `nodes` are the direct children of that node (an empty array is
  valid for a leaf; an unknown `node_id` is a tool error).
- `depth` controls how many levels are returned (default 1 = only the requested
  sibling list; maximum 5).
- `max_nodes` caps the total number of returned nodes across all levels (default
  150, maximum 500).
- `total` is the full size of the selected subtree, and `truncated` is `true` when
  fewer than `total` nodes were returned. Use a returned node id with `node_id` (or
  a smaller `depth`) to navigate deeper.
- `hasChildren` tells you whether a node can be expanded; `children` is present only
  for expanded levels. Node fields are `nodeId`, `title`, `summary?`, `structure?`,
  `tokenCount?`, `hasChildren` and optional `children`.

Example node:

```json
{
  "nodeId": "n8c1f0a3b21",
  "title": "Article 4",
  "summary": "Deadlines and business-day computation.",
  "structure": "h2",
  "tokenCount": 312,
  "hasChildren": true
}
```

### `read_section`

Returns one section: compact metadata, its own Markdown `text` (omitted when the
section has no body, such as a pure container or a parent whose body was split into
chunk children) and its direct `children` metadata (no text). Use child node ids to
continue reading.

- `max_chars` bounds the returned text (default 12000, minimum 200, maximum 50000).
- `textLength` is the full text length before slicing; `truncated` is `true` when
  the text was sliced.
- `hasChildren` mirrors whether `children` is non-empty.

### Search tools

All search tools are **language-aware**: queries and indexed fields use the
document's detected `language` via Postgres `alexandria_ts_config` (stemming and
stop words for supported languages; `simple` for `und`/unsupported). Queries use
Postgres websearch syntax: words, `"quoted phrases"`, `OR`, and `-excluded` terms.
`limit` is clamped to 1–50.

- `find_documents` searches document cards (`name`, `summary`, `keywords`) inside
  one collection and returns ranked document cards (including `language`). The
  card name is weighted highest, then summary and keywords. Useful when you know
  the collection but not the document.
- `find_in_document` searches sections of one document and returns compact hits:
  `nodeId`, `title`, `summary?`, `structure?`, `tokenCount?`, `snippet` and `path`.
  Titles are weighted highest, then summaries, then body text.
- `find_in_collection` searches sections across all documents in one collection and
  returns the same hit fields plus `docId` and `docName`. It splits the query per
  distinct language in the collection, so Postgres uses the composite
  `(collection_id, language, ...)` GIN indexes and never scans nodes from other
  collections.

Search hits never include full section text. `snippet` is a single short fragment
from `ts_headline` with matched terms surrounded by `**` (for example
`"los **plazos** se computan..."`). `path` is the ancestor title list from the
document root to the hit's parent, useful for showing where a hit lives. Call
`read_section` with a returned `nodeId` to read the content.

## Configuration

All variables are read from the environment (`.env` is loaded by Bun). When starting
through the CLI, flags override the matching variable.

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `READER_DATABASE_URL` | — (required) | Postgres connection for the read-only role created by `db/roles.sql`. |
| `MCP_PORT` | `3002` | HTTP port. |
| `MCP_HOST` | `127.0.0.1` | Bind address. |
| `MCP_ALLOWED_HOSTS` | `localhost,127.0.0.1,[::1]` | Comma-separated allowed `Host` hostnames (port-agnostic). |
| `MCP_ALLOWED_ORIGINS` | `localhost,127.0.0.1,[::1]` | Comma-separated allowed `Origin` hostnames (port-agnostic). |
| `MCP_AUTH_ENABLED` | `false` | Set to `true` to require `Authorization: Bearer <key>` on every `/mcp` request. |
| `MCP_API_KEY` | unset | Incoming API key accepted when auth is enabled (required in that case). Must not contain whitespace. |

Missing or invalid values (missing `READER_DATABASE_URL`, non-integer or out-of-range
ports, missing `MCP_API_KEY` when auth is enabled, ...) make the process exit on
startup with a clear error. The server also runs `select 1` at startup so a bad
reader connection fails immediately instead of on the first tool call.

## Read-only database access

`db/roles.sql` creates `alexandria_reader` with `SELECT` on `collections`,
`documents` and `nodes`, `EXECUTE` on `alexandria_ts_config(text)`, and
`default_transaction_read_only = on`. The migration/schema enables the
`btree_gin` extension for the composite search indexes; extension functions have
default `EXECUTE` for `PUBLIC`, so the reader role can use the indexes without
extra grants. The MCP server only calls functions in
`src/db/read.ts`; it never touches `jobs` or writes to the database. Because the
indexer publishes a document in a single Postgres transaction, MCP readers see
completed documents only, never a half-written tree.

## Code layout

| File | Responsibility |
| ---- | -------------- |
| `index.ts` | Guarded Streamable HTTP handler (`createMcpRequestHandler`, Host/Origin validation + optional Bearer API-key gate), `startMcpServer`, standalone entrypoint. Re-exports `createMcpServer`. |
| `config.ts` | Environment parsing and defaults (`loadMcpConfig`). |
| `server.ts` | `createMcpServer(db)` and registration of the seven read-only tools (`MCP_SERVER_VERSION = "1.2.0"`). |
| `schemas.ts` | Zod output schemas for the compact tool results. |

Shared auth helpers live in `src/utils/auth.ts` (`loadApiKeyAuth`, `isAuthorizedApiKey`,
constant-time key comparison) and `src/types/auth.ts` (`ApiKeyAuthConfig`).

Shared types live in `src/types/mcp.ts` (`McpConfig`, `McpRequestHandler`,
`RunningMcp`); CLI flag types are in `src/types/cli.ts` (`McpUpFlags`). The shared
`parseInteger` / `parseList` helpers live in `src/utils/env.ts`. Document, outline,
section and search result types live in `src/types/docs.ts`.
