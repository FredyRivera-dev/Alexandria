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

There are no embeddings: navigation follows the document card → outline → section tree.

```
list_collections
  └─ get_collection(collection_id)              → document cards
       └─ get_document_outline(doc_id[, node_id]) → outline / children
            └─ read_section(doc_id, node_id)      → node text + direct children
```

Shortcuts: `find_documents(collection_id, query)` and `find_in_document(doc_id, query)`.

## Running

```sh
bun run db:up                                  # dev Postgres; applies db/schema.sql + db/roles.sql
bun run src/index.ts mcp up                    # or: bun run start-mcp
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
| `-h`, `--help` | | | Show the options for the command. |

The server stops cleanly on `Ctrl+C` (`SIGINT`/`SIGTERM`).

Other scripts: `bun run dev-mcp` (CLI in watch mode), `bun run dev-server-mcp`
(runs `src/mcp/index.ts` directly).

## HTTP endpoint

Base URL defaults to `http://127.0.0.1:3002`; the MCP endpoint is `/mcp`
(Streamable HTTP, stateless per-request server instances).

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

### Host and Origin validation

`createMcpHandler` does not validate `Host` or `Origin`, so the server places
`hostHeaderValidationResponse` and `originValidationResponse` in front of it.
This prevents DNS rebinding when bound to localhost.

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

All tools are read-only (`annotations.readOnlyHint: true`), return structured
content validated by a Zod output schema plus its JSON text rendering, and report
recoverable failures as `isError: true` results whose `content[0].text` explains the
fix (for example, a missing collection or document id).

| Tool | Input | Returns |
| ---- | ----- | ------- |
| `list_collections` | none | `{ collections: CollectionListItem[] }` |
| `get_collection` | `collection_id` | `CollectionDetails` (metadata + document cards) |
| `get_document_outline` | `doc_id`, optional `node_id` | `{ document, nodes: OutlineNode[] }` |
| `read_section` | `doc_id`, `node_id` | `Section` (own text + direct children metadata) |
| `find_documents` | `collection_id`, `query`, optional `limit` (1–50, default 10) | `{ documents: DocumentCard[] }` |
| `find_in_document` | `doc_id`, `query`, optional `limit` (1–50, default 10) | `{ hits: NodeSearchHit[] }` |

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
LLM-generated catalog layer: `id`, `name`, `summary`, `keywords`.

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
      "keywords": ["acme", "msa", "services"]
    }
  ]
}
```

### `get_document_outline`

Returns the document header (`id`, `name`, `summary`) and outline nodes. Node metadata
includes `nodeId`, `parentId`, `position`, `depth`, `title`, summary, `structure`,
`startIndex`, `endIndex`, `tokenCount`, `hasChildren`, `docName` and `docDescription`.
It never includes node text.

- Without `node_id`, `nodes` are the document's top-level nodes.
- With `node_id`, `nodes` are the direct children of that node (an empty array is
  valid for a leaf; an unknown `node_id` is a tool error).

### `read_section`

Returns one section: all outline metadata plus its own Markdown `text` (or `null`
for container headings with no body) and its direct `children` (metadata only, no
text). Use child node ids to continue reading.

### `find_documents`

Full-text search over document cards inside one collection (`websearch_to_tsquery`
with the `simple` configuration). Returns document cards ranked by relevance. Useful
when you know the collection but not the document.

### `find_in_document`

Full-text search over sections of one document. Returns matching nodes (`nodeId`,
`parentId`, `depth`, `title`, `summary`, `tokenCount`) without text; call
`read_section` with a returned `nodeId` to read the content.

Search queries use Postgres websearch syntax: words, `"quoted phrases"`, `OR`, and
`-excluded` terms. `limit` is clamped to 1–50.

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

Missing or invalid values (missing `READER_DATABASE_URL`, non-integer or out-of-range
ports, ...) make the process exit on startup with a clear error. The server also runs
`select 1` at startup so a bad reader connection fails immediately instead of on the
first tool call.

## Read-only database access

`db/roles.sql` creates `alexandria_reader` with `SELECT` on `collections`,
`documents` and `nodes` and sets `default_transaction_read_only = on`. The MCP server
only calls functions in `src/db/read.ts`; it never touches `jobs` or writes to the
database. Because the indexer publishes a document in a single Postgres transaction,
MCP readers see completed documents only, never a half-written tree.

## Code layout

| File | Responsibility |
| ---- | -------------- |
| `index.ts` | Guarded Streamable HTTP handler (`createMcpRequestHandler`), `startMcpServer`, standalone entrypoint. Re-exports `createMcpServer`. |
| `config.ts` | Environment parsing and defaults (`loadMcpConfig`). |
| `server.ts` | `createMcpServer(db)` and registration of the six read-only tools. |
| `schemas.ts` | Zod output schemas for tool results. |

Shared types live in `src/types/mcp.ts` (`McpConfig`, `McpRequestHandler`,
`RunningMcp`); CLI flag types are in `src/types/cli.ts` (`McpUpFlags`). The shared
`parseInteger` / `parseList` helpers live in `src/utils/env.ts`.
