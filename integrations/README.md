# Integrations

Guides for connecting external clients and tools to Alexandria's document index.

All guides assume the MCP server is running locally with its default settings:

- Endpoint: `http://127.0.0.1:3002/mcp` (Streamable HTTP)
- CLI: `bun run start-mcp` or `alexandria mcp up`
- Database: Postgres with at least one published document, reached through
  `READER_DATABASE_URL` (read-only role)

The MCP server is independent from the indexer HTTP API: it only reads committed
rows from Postgres and does not need the indexer process to be running. Both
servers support optional Bearer API-key authentication (`--auth-enabled` with
`--auth-key`, or the corresponding `INDEXER_API_KEY` / `MCP_API_KEY`
environment variable); the guides show how to pass the header when it is
enabled.

## Available guides

| Guide | Client |
| ----- | ------ |
| [anthropic.md](anthropic.md) | Anthropic (Messages / beta MCP) |
| [ai-sdk.md](ai-sdk.md) | Vercel AI SDK (`@ai-sdk/mcp` + `@ai-sdk/openai-compatible`) |
| [claude-code.md](claude-code.md) | Claude Code (CLI / IDE, Streamable HTTP) |
| [codex.md](codex.md) | OpenAI Codex (CLI / IDE / desktop, `config.toml`) |
| [opencode.md](opencode.md) | OpenCode V2 |
| [openai.md](openai.md) | OpenAI (Responses API) |
| [openai-compatible.md](openai-compatible.md) | OpenAI SDK with OpenAI-compatible endpoints (Ollama, vLLM, LM Studio, ...) |

## Adding a guide

Create one Markdown file per client in this folder and add it to the table above.
Keep each guide focused on:

1. Prerequisites (running MCP server, configuration).
2. How to register the server in the client.
3. Which tools are exposed and how to use them.
4. Troubleshooting the common local connection problems.

For the server's own API, configuration variables and remote-bind options, see
[`src/mcp/README.md`](../src/mcp/README.md).
