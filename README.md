# Alexandria

Alexandria is a document indexing system and MCP server: it ingests files, builds searchable document trees in PostgreSQL, and exposes them to AI clients through the Model Context Protocol.

## Layout

```text
.
├── db/
│   ├── migrations/
│   ├── roles.sql
│   └── schema.sql
├── docker/
│   └── docker-compose.db.yml
├── integrations/
│   ├── anthropic.md
│   ├── ai-sdk.md
│   ├── claude-code.md
│   ├── codex.md
│   ├── opencode.md
│   ├── openai.md
│   ├── openai-compatible.md
│   └── README.md
├── src/
│   ├── db/
│   ├── indexer/
│   │   ├── ai/
│   │   └── utils/
│   ├── mcp/
│   ├── types/
│   ├── utils/
│   └── index.ts
├── test/
│   ├── fixtures/
│   └── helpers/
├── .env.example
├── LICENSE
├── package.json
└── tsconfig.json
```
