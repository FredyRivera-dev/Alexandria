# Claude Code

[Claude Code](https://code.claude.com/docs/en/mcp) connects to remote MCP
servers over Streamable HTTP. Alexandria serves Streamable HTTP at `/mcp` and
exposes its seven read-only document tools, so Claude Code can browse
collections, outlines and sections directly.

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

### Using the CLI (recommended for a personal setup)

Without auth (the default local server):

```sh
claude mcp add --transport http alexandria http://127.0.0.1:3002/mcp
```

With API-key auth enabled on the MCP server (`--auth-enabled` and
`MCP_API_KEY`), pass the header:

```sh
claude mcp add --transport http alexandria http://127.0.0.1:3002/mcp \
  --header "Authorization: Bearer $MCP_API_KEY"
```

With double quotes your shell expands `$MCP_API_KEY` and the literal key is
saved in Claude Code's private config. That is fine for the default **local**
scope, but do not use that form with `--scope project` (it writes the secret
into the committed `.mcp.json`); use the environment-variable reference below
instead.

Check the connection from the shell or inside a session:

```sh
claude mcp list
claude mcp get alexandria
```

```text
/mcp
```

### Scopes

`claude mcp add` writes to one of three scopes:

| Scope | Flag | Stored in | Shared with team |
| ----- | ---- | --------- | ---------------- |
| Local (default) | `--scope local` | `~/.claude.json`, under this project | No |
| Project | `--scope project` | `.mcp.json` at the project root | Yes, via version control |
| User | `--scope user` | `~/.claude.json`, available in every project | No |

For example, to make Alexandria available in every project:

```sh
claude mcp add --transport http --scope user alexandria \
  http://127.0.0.1:3002/mcp
```

### Project `.mcp.json` (recommended for teams and secrets)

Create `.mcp.json` at the project root. The `type` field is required for a URL
entry (`"http"` or its alias `"streamable-http"`); an entry with `url` but no
`type` is read as a stdio server and skipped.

Without auth:

```json
{
  "mcpServers": {
    "alexandria": {
      "type": "http",
      "url": "http://127.0.0.1:3002/mcp"
    }
  }
}
```

With API-key auth, reference an environment variable instead of writing the
key. Claude Code expands `${VAR}` and `${VAR:-default}` in `url` and `headers`
when the session starts:

```json
{
  "mcpServers": {
    "alexandria": {
      "type": "http",
      "url": "http://127.0.0.1:3002/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_API_KEY}"
      }
    }
  }
}
```

Export `MCP_API_KEY` in the shell that launches Claude Code (for example in
`~/.bashrc` / `~/.zshrc`). Use a custom variable name such as `MCP_API_KEY`:
Claude Code deliberately reads its own credential names (`ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, cloud-provider keys, ...) as empty in remote-server
headers so a project config cannot exfiltrate them.

A configured `Authorization` header disables the OAuth flow for that server:
Alexandria uses a static key (or no auth), never OAuth, so this is the intended
setup. If the header is rejected, Claude Code reports a failed connection
instead of starting OAuth.

Project-scoped servers from `.mcp.json` require an approval prompt on first use
(or trust the folder). To reset those choices:

```sh
claude mcp reset-project-choices
```

## Use the tools

Claude Code exposes MCP tools as `mcp__<server>__<tool>`, so Alexandria's tools
are:

| Tool | Full name | Input | Purpose |
| ---- | --------- | ----- | ------- |
| List collections | `mcp__alexandria__list_collections` | none | List collections and document counts. Start here. |
| Get collection | `mcp__alexandria__get_collection` | `collection_id` | Compact document cards (`id`, `name`, `summary`, `keywords`, `language`). |
| Document outline | `mcp__alexandria__get_document_outline` | `doc_id`, optional `node_id`, `depth` (1–5, default 1), `max_nodes` (1–500, default 150) | Bounded outline subtree; `truncated`/`total` report missing nodes. |
| Read section | `mcp__alexandria__read_section` | `doc_id`, `node_id`, optional `max_chars` (200–50000, default 12000) | Section Markdown text slice plus direct children metadata. |
| Search documents | `mcp__alexandria__find_documents` | `collection_id`, `query`, optional `limit` | Language-aware full-text search over document cards. |
| Search collection | `mcp__alexandria__find_in_collection` | `collection_id`, `query`, optional `limit` | Language-aware full-text search over all sections in a collection. |
| Search document | `mcp__alexandria__find_in_document` | `doc_id`, `query`, optional `limit` | Language-aware full-text search over sections of one document. |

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
with `**`) and an ancestor `path`, so Claude only calls `read_section` for the
hits that matter. Search terms are stemmed in each document's detected
`language`.

## Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| Server shows `✘` / connection failed in `/mcp` | The MCP server is not running or the URL/port is wrong. Start `bun run start-mcp` and check `MCP_PORT`. |
| `401` / unauthorized | The server runs with `--auth-enabled` / `MCP_AUTH_ENABLED=true`. Export `MCP_API_KEY` in the environment of the Claude Code process and keep the `Authorization: Bearer ${MCP_API_KEY}` header. If the variable is unset, Claude Code leaves the literal `${MCP_API_KEY}` in the header (and warns in `claude mcp list`), so the server rejects it. |
| Claude starts an OAuth flow against Alexandria | Remove any OAuth configuration; Alexandria has no OAuth. A present `Authorization` header disables OAuth fallback. For a local no-auth server, remove the header entirely. |
| `.mcp.json` server is ignored or never asked to approve | Approve the project server on first use, trust the folder, and check `/mcp`. Run `claude mcp reset-project-choices` to see the prompt again. |
| `has a "url" but no "type"` error | Add `"type": "http"` to the server entry. |
| `403` or host/origin rejection | Use `http://127.0.0.1:3002/mcp` or `localhost`. If binding `MCP_HOST=0.0.0.0`, also set `MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS` to the hostnames you connect with. |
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

- [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp)
- [Claude Code MCP quickstart](https://code.claude.com/docs/en/mcp-quickstart)
- [Alexandria MCP server](../src/mcp/README.md)
