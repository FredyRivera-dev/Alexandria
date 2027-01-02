<p align="center">
  <img src="image/alexandria.png" alt="Alexandria: Vectorless Document Index for Reasoning-Based Search" width="100%">
</p>

# Alexandria

Alexandria is a **vectorless document index for reasoning-based search**. It turns files into structured, navigable document trees in PostgreSQL and exposes them to AI clients through the Model Context Protocol (MCP).

There are no embeddings or vector database: agents reason over document cards, outlines and sections, with full-text search as a quick shortcut.

## Why vectorless?

- **Structure over similarity.** Documents are indexed as hierarchies of meaningful sections instead of isolated text chunks.
- **Reasoning-first navigation.** An AI client can inspect the collection, choose a document, follow its outline and read only the sections it needs.
- **Inspectable by design.** What was indexed, how it was organized and what each section says are stored explicitly in PostgreSQL.
- **No vector infrastructure.** One PostgreSQL database holds documents, the section tree and full-text search.

## How it works

1. **Index:** The indexer receives uploaded files, converts them to Markdown/blocks, builds a section tree, reviews questionable outlines with an LLM and summarizes the document and its nodes.
2. **Publish:** The document card, hierarchy and search vectors are written atomically to PostgreSQL.
3. **Reason:** The standalone MCP server exposes read-only navigation and search tools over committed documents, without needing the indexer running.

## Documentation

| Area | Contents |
| ---- | -------- |
| [Indexer](src/indexer/README.md) | Ingestion pipeline, HTTP API, queue/concurrency, LLM enrichment and configuration. |
| [MCP server](src/mcp/README.md) | Navigation tools, transport, authentication and server configuration. |
| [Integrations](integrations/README.md) | Setup guides for Claude Code, Codex, OpenCode, Anthropic, OpenAI, AI SDK and OpenAI-compatible clients. |

## Quick start

```sh
bun install
cp .env.example .env   # configure database and LLM provider
bun run db:up
bun run start          # indexer API + worker
bun run start-mcp      # MCP server (another terminal)
```

See the component READMEs above for detailed configuration and usage.

## Project layout

```text
.
├── db/                 # PostgreSQL schema, roles and migrations
├── docker/             # local PostgreSQL setup
├── image/              # project banner
├── integrations/       # client guides
├── src/
│   ├── db/             # database access
│   ├── indexer/        # ingestion pipeline and HTTP API
│   ├── mcp/            # standalone MCP server
│   ├── types/          # shared types
│   ├── utils/          # shared utilities
│   └── index.ts        # CLI entrypoint
├── test/               # tests, fixtures and helpers
├── .env.example
├── LICENSE
├── package.json
└── tsconfig.json
```

## License

See [LICENSE](LICENSE).
