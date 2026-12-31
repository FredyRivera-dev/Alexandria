# OpenAI Codex

[Codex](https://developers.openai.com/codex/mcp) (CLI, IDE extension and ChatGPT
desktop app, which share the same `config.toml`) connects to remote MCP servers
over Streamable HTTP. Alexandria serves Streamable HTTP at `/mcp` and exposes
its seven read-only document tools, so Codex can browse collections, outlines
and sections directly.

## Prerequisites

1. Postgres is running and has at least one indexed document:

   ```sh
   bun run db:up
   ```

2. The Alexandria MCP server is running (default port `3002`):

   ```sh
   bun run start-mcp        # or: bun run dev-mcp
   # or directly: bun run src/index.ts mcp up
   ```

3. Verify the endpoint responds:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' \
     -X POST http://127.0.0.1:3002/mcp \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

   A `200` means the MCP server is ready. If the server was started with
   `--auth-enabled`, add `-H "Authorization: Bearer $MCP_API_KEY"`; without the
   key the endpoint returns `401`.

The indexer itself does not need to be running to read documents.

## Register the server

### Using the CLI (recommended)

Without auth (the default local server):

```sh
codex mcp add alexandria --url http://127.0.0.1:3002/mcp
codex mcp list
```

With API-key auth enabled on the MCP server (`--auth-enabled` and
`MCP_API_KEY`), pass the **name of the environment variable** that holds the
key. Codex reads it from its own environment and sends
`Authorization: Bearer <value>` on every request; the secret is never written
to `config.toml`:

```sh
export MCP_API_KEY=your-mcp-api-key
codex mcp add alexandria \
  --url http://127.0.0.1:3002/mcp \
  --bearer-token-env-var MCP_API_KEY
```

`codex mcp add` writes to the user config (`~/.codex/config.toml`, or
`$CODEX_HOME/config.toml`). Run `codex mcp list` or open `/mcp` in the Codex
TUI to inspect the connection.

### Manual configuration

Merge the server table into `~/.codex/config.toml`:

```toml
[mcp_servers.alexandria]
url = "http://127.0.0.1:3002/mcp"
```

With API-key auth:

```toml
[mcp_servers.alexandria]
url = "http://127.0.0.1:3002/mcp"
bearer_token_env_var = "MCP_API_KEY"
```

For headers other than `Authorization: Bearer`, use `http_headers` (static
values) or `env_http_headers` (header name → environment variable name):

```toml
[mcp_servers.alexandria]
url = "http://127.0.0.1:3002/mcp"
http_headers = { "X-Custom-Header" = "static-value" }

[mcp_servers.alexandria.env_http_headers]
X-Api-Key = "ALEXANDRIA_API_KEY"
```

### Project-scoped config

To share the server with a repository, put the same table in
`.codex/config.toml` at the project root. Codex only loads project config from
**trusted** projects; if the server does not appear, trust the folder (or keep
the entry in `~/.codex/config.toml`).

### Useful options

```toml
[mcp_servers.alexandria]
url = "http://127.0.0.1:3002/mcp"
startup_timeout_sec = 10   # default
tool_timeout_sec = 60     # default; raise if a slow query times out
# enabled = false         # disable without deleting the table
# enabled_tools = ["list_collections", "find_in_collection"]
# default_tools_approval_mode = "auto"   # auto | prompt | writes | approve
```

Alexandria marks every tool as read-only (`readOnlyHint: true`).

## Use the tools

Codex exposes the tools under the `mcp__alexandria__<tool>` namespace (for
example `mcp__alexandria__list_collections`). You normally just describe the
task and Codex calls them.

| Tool | Input | Purpose |
| ---- | ----- | ------- |
| `mcp__alexandria__list_collections` | none | List collections and document counts. Start here. |
| `mcp__alexandria__get_collection` | `collection_id` | Get a collection's compact document cards (`id`, `name`, `summary`, `keywords`, `language`). |
| `mcp__alexandria__get_document_outline` | `doc_id`, optional `node_id`, optional `depth` (1–5, default 1), optional `max_nodes` (1–500, default 150) | Get a bounded outline subtree: top-level nodes, or the direct children of `node_id`. `truncated`/`total` report missing nodes. |
| `mcp__alexandria__read_section` | `doc_id`, `node_id`, optional `max_chars` (200–50000, default 12000) | Read a section's Markdown text slice plus its direct children metadata. |
| `mcp__alexandria__find_documents` | `collection_id`, `query`, optional `limit` | Language-aware full-text search over document cards in a collection. |
| `mcp__alexandria__find_in_collection` | `collection_id`, `query`, optional `limit` | Language-aware full-text search over all sections in a collection. |
| `mcp__alexandria__find_in_document` | `doc_id`, `query`, optional `limit` | Language-aware full-text search over sections of one document. |

Typical navigation flow:

```text
list_collections
  -> get_collection(collection_id)
       -> find_in_collection(collection_id, query)       # when looking for a topic
            -> read_section(doc_id, node_id)
       -> get_document_outline(doc_id, depth=2)          # when browsing a document
            -> get_document_outline(doc_id, node_id)
                 -> read_section(doc_id, node_id, max_chars=...)
```

Example prompts:

- "List the collections in Alexandria."
- "Search the `laws` collection for sections about due process."
- "Show me the outline of document `<doc_id>` two levels deep."
- "Read section `<node_id>` of document `<doc_id>`."
- "Which document in the `manuals` collection mentions quarterly calibration?"

All tools are read-only. Outlines are bounded by `depth`/`max_nodes` and
section text by `max_chars`; search hits carry a short `snippet` (matches marked
with `**`) and an ancestor `path`, so the model only calls `read_section` for
the hits that matter. Search terms are stemmed in each document's detected
`language`.

## Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| Server missing from `codex mcp list` / `/mcp` | The entry is in a project `.codex/config.toml` but the folder is not trusted, or the table name is wrong. Use `~/.codex/config.toml` or trust the project. |
| `ECONNREFUSED` when connecting | The MCP server is not running or the port differs. Start `bun run start-mcp` and check `MCP_PORT` / the configured URL. |
| `401` from the MCP endpoint | The server runs with `--auth-enabled` / `MCP_AUTH_ENABLED=true`. Export `MCP_API_KEY` (matching the server key) in the environment that launches Codex, keep `bearer_token_env_var = "MCP_API_KEY"`, and restart Codex. A GUI/IDE launch may not inherit shell exports; set the variable in the login environment. |
| Codex starts an OAuth/browser flow | Alexandria uses a static API key (or no auth), not OAuth. Do not run `codex mcp login`; configure `bearer_token_env_var` for an auth-enabled server, or remove auth from the local server. |
| `403` or host/origin rejection | Use `http://127.0.0.1:3002/mcp` or `localhost`. If binding `MCP_HOST=0.0.0.0`, also set `MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS` to the hostnames you connect with. |
| Tool calls time out | Raise `tool_timeout_sec` for the `alexandria` table (default `60`). |
| Tools connect but return no documents | Postgres is reachable but empty, or the document is still queued/failed. Check `GET /jobs/:id` on the indexer API (`http://localhost:3001`). |
| Search misses accented/stemmed words or new `language` fields are missing | The database predates language-aware search or documents were indexed before it. Run `db/migrations/001_language_and_search.sql`, re-apply `db/roles.sql`, and reindex. |
| Server fails at startup | `READER_DATABASE_URL` is missing or invalid, `MCP_API_KEY` is missing when `MCP_AUTH_ENABLED=true`, or the read-only role was not created. See `src/mcp/README.md`. |

The MCP server binds `127.0.0.1` by default and uses the read-only
`alexandria_reader` role, so it can run locally with no auth unless
`--auth-enabled` is passed. When exposing it to other machines, enable
`--auth-enabled` (or `MCP_AUTH_ENABLED=true`) with a strong `MCP_API_KEY` and
keep network access controls.

For server configuration, remote binding and the full API reference, see
[`src/mcp/README.md`](../src/mcp/README.md).

## References

- [Codex MCP documentation](https://developers.openai.com/codex/mcp)
- [Codex `config.toml` reference](https://developers.openai.com/codex/config-reference)
- [Alexandria MCP server](../src/mcp/README.md)
