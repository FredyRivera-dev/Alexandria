<div align="center">

# Alexandria

<img src="/image/alexandria.png" width="800"/>

A vectorless document index for reasoning-based search. Alexandria ingests files, builds hierarchical document trees in PostgreSQL, and exposes compact navigation and full-text search tools to AI clients through the Model Context Protocol, without embeddings.

</div>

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
