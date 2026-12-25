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

   A `200` means the MCP server is ready.

The indexer itself does not need to be running to read documents.

## Register the server

### Using the CLI (recommended)

```sh
opencode mcp add alexandria --global --url http://127.0.0.1:3002/mcp
opencode mcp list
```

`--global` writes the server to `~/.config/opencode/opencode.jsonc` so it is
available in every project. Omit it to write to the project config instead.

### Manual configuration

OpenCode V2 configures servers under `mcp.servers`. Merge this into
`~/.config/opencode/opencode.jsonc` (or the project's `opencode.jsonc`) without
removing your existing settings:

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

`oauth: false` is explicit because Alexandria has no authentication; it only
accepts local connections by default. No headers or API keys are required.

Config changes apply live, no restart is needed. Use `/reload` to force a full
reload and `/mcps` in the TUI to inspect connection status.

## Use the tools

OpenCode exposes MCP tools as `<server>_<tool>` (or under
`tools.alexandria.<tool>` in the default Code Mode):

| Tool | Input | Purpose |
| ---- | ----- | ------- |
| `alexandria_list_collections` | none | List collections and document counts. Start here. |
| `alexandria_get_collection` | `collection_id` | Get a collection's document cards (`id`, `name`, `summary`, `keywords`). |
| `alexandria_get_document_outline` | `doc_id`, optional `node_id` | List top-level outline nodes, or the direct children of `node_id`. |
| `alexandria_read_section` | `doc_id`, `node_id` | Read a section's Markdown text and its direct children. |
| `alexandria_find_documents` | `collection_id`, `query`, optional `limit` | Full-text search over document cards. |
| `alexandria_find_in_document` | `doc_id`, `query`, optional `limit` | Full-text search over sections of one document. |

Typical navigation flow:

```text
list_collections
  -> get_collection(collection_id)
       -> get_document_outline(doc_id)
            -> get_document_outline(doc_id, node_id)
                 -> read_section(doc_id, node_id)
```

Example prompts:

- "List the collections in Alexandria."
- "Search the `laws` collection for documents about due process."
- "Show me the outline of document `<doc_id>`."
- "Read section `<node_id>` of document `<doc_id>`."

All tools are read-only. `get_document_outline` returns metadata and summaries
but never section text; use `read_section` to read a node's content.

## Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| `ECONNREFUSED` when connecting | The MCP server is not running or the port differs. Start `bun run start-mcp` and check `MCP_PORT` / the configured URL. |
| `403` or host/origin rejection | Use `http://127.0.0.1:3002/mcp` or `localhost`. If binding `MCP_HOST=0.0.0.0`, also set `MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS` to the hostnames you connect with. |
| `opencode mcp list` shows `needs authentication` | Alexandria has no OAuth. Set `"oauth": false` on the `alexandria` server entry. |
| Tools connect but return no documents | Postgres is reachable but empty, or the document is still queued/failed. Check `GET /jobs/:id` on the indexer API (`http://localhost:3001`). |
| Server fails at startup | `READER_DATABASE_URL` is missing or invalid, or the read-only role was not created. See `src/mcp/README.md`. |

The MCP server binds `127.0.0.1` by default and uses the read-only
`alexandria_reader` role, so it can be run locally with no extra auth. Do not expose
it to other machines without network access controls.

For server configuration, remote binding and the full API reference, see
[`src/mcp/README.md`](../src/mcp/README.md).
