# OpenCode

[OpenCode](https://opencode.ai) V2 can connect to remote MCP servers over
Streamable HTTP. Alexandria exposes its read-only document index as a remote MCP
server, so OpenCode agents can browse collections, outlines and sections directly.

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

```sh
opencode mcp add alexandria --global --url http://127.0.0.1:3002/mcp
opencode mcp list
```

`--global` writes the server to `~/.config/opencode/opencode.jsonc` so it is
available in every project. Omit it to write to the project config instead.

If the MCP server runs with `--auth-enabled`, include the header and make sure
OAuth stays disabled:

```sh
opencode mcp add alexandria --global --url http://127.0.0.1:3002/mcp \
  --header 'Authorization=Bearer {env:MCP_API_KEY}'
```

Then check that the `alexandria` entry includes `"oauth": false` (see the manual
configuration below).

### Manual configuration

OpenCode V2 configures servers under `mcp.servers`. Merge this into
`~/.config/opencode/opencode.jsonc` (or the project's `opencode.jsonc`) without
removing your existing settings.

With the MCP server running without auth (the default):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "alexandria": {
        "type": "remote",
        "url": "http://127.0.0.1:3002/mcp",
        "oauth": false
      }
    }
  }
}
```

With API-key auth enabled on the MCP server (`--auth-enabled` and
`MCP_API_KEY`, or `MCP_AUTH_ENABLED=true` and `MCP_API_KEY`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "alexandria": {
        "type": "remote",
        "url": "http://127.0.0.1:3002/mcp",
        "oauth": false,
        "headers": {
          "Authorization": "Bearer {env:MCP_API_KEY}"
        }
      }
    }
  }
}
```

OpenCode sends the header on every Streamable HTTP request after resolving
`{env:MCP_API_KEY}` from its environment. Set `"oauth": false` in both cases:
Alexandria does not implement OAuth discovery, and OpenCode otherwise assumes
OAuth for remote servers.

`oauth: false` is explicit because Alexandria uses a static (or no) credential;
it only accepts local connections by default. No headers or API keys are
required when auth is disabled.

Config changes apply live, no restart is needed. Use `/reload` to force a full
reload and `/mcps` in the TUI to inspect connection status.

## Use the tools

OpenCode exposes MCP tools as `<server>_<tool>` (or under
`tools.alexandria.<tool>` in the default Code Mode):

| Tool | Input | Purpose |
| ---- | ----- | ------- |
| `alexandria_list_collections` | none | List collections and document counts. Start here. |
| `alexandria_get_collection` | `collection_id` | Get a collection's compact document cards (`id`, `name`, `summary`, `keywords`, `language`). |
| `alexandria_get_document_outline` | `doc_id`, optional `node_id`, optional `depth` (1–5, default 1), optional `max_nodes` (1–500, default 150) | Get a bounded outline subtree: top-level nodes, or the direct children of `node_id`. `truncated`/`total` report missing nodes. |
| `alexandria_read_section` | `doc_id`, `node_id`, optional `max_chars` (200–50000, default 12000) | Read a section's Markdown text slice plus its direct children metadata. |
| `alexandria_find_documents` | `collection_id`, `query`, optional `limit` | Language-aware full-text search over document cards in a collection. |
| `alexandria_find_in_collection` | `collection_id`, `query`, optional `limit` | Language-aware full-text search over all sections in a collection. |
| `alexandria_find_in_document` | `doc_id`, `query`, optional `limit` | Language-aware full-text search over sections of one document. |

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

All tools are read-only. `get_document_outline` returns a compact tree with
`summary`, `structure`, `tokenCount` and `hasChildren` (no text), bounded by
`depth`/`max_nodes`; use `read_section` to read a node's content, bounded by
`max_chars`. Search hits are compact too: each has a short `snippet` with matches
marked by `**` and `path` (ancestor titles) so you can call `read_section` only
for the hits that matter. Search terms are stemmed in each document's detected
`language`.

## Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| `ECONNREFUSED` when connecting | The MCP server is not running or the port differs. Start `bun run start-mcp` and check `MCP_PORT` / the configured URL. |
| `401` on the MCP endpoint | If the server runs with `--auth-enabled` / `MCP_AUTH_ENABLED=true`, set `MCP_API_KEY` in OpenCode's environment and add `Authorization: Bearer {env:MCP_API_KEY}` under `headers` (matching the server key). |
| `403` or host/origin rejection | Use `http://127.0.0.1:3002/mcp` or `localhost`. If binding `MCP_HOST=0.0.0.0`, also set `MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS` to the hostnames you connect with. |
| `opencode mcp list` shows `needs authentication` | Alexandria has no OAuth. Set `"oauth": false` on the `alexandria` server entry. If auth is enabled, also configure the `Authorization` header as shown above. |
| Tools connect but return no documents | Postgres is reachable but empty, or the document is still queued/failed. Check `GET /jobs/:id` on the indexer API (`http://localhost:3001`). |
| Search misses accented/stemmed words or new `language` fields are missing | The database predates language-aware search or documents were indexed before it. Run `db/migrations/001_language_and_search.sql`, re-apply `db/roles.sql`, and reindex. |
| Server fails at startup | `READER_DATABASE_URL` is missing or invalid, `MCP_API_KEY` is missing when `MCP_AUTH_ENABLED=true`, or the read-only role was not created. See `src/mcp/README.md`. |

The MCP server binds `127.0.0.1` by default and uses the read-only
`alexandria_reader` role, so it can be run locally with no auth unless
`--auth-enabled` is passed. When exposing it to other machines, enable
`--auth-enabled` (or `MCP_AUTH_ENABLED=true`) with a strong `MCP_API_KEY` and
keep network access controls.

For server configuration, remote binding and the full API reference, see
[`src/mcp/README.md`](../src/mcp/README.md).
