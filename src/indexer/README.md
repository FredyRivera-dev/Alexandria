# Alexandria Indexer

The indexer turns uploaded files into navigable documents in Postgres.

It receives a file through HTTP, keeps the original in a local `docsJob` directory,
converts it to Markdown (and, for structured formats, a format-agnostic block
stream), builds a section tree from its headings, optionally reviews that tree
with an LLM, splits oversized bodies into bounded chunks, uses an LLM to generate
the document card (including the detected language) and the per-section summaries
that make up the document index, and publishes everything in a single transaction.
A pool of polling workers (`INDEXER_CONCURRENCY`, default 3) processes the queue
inside the same process.

```
client
  │  POST /jobs (multipart)
  ▼
Hono API ──► docsJob/<jobKey>/source.<ext>   (original file + meta.json)
  │
  └────────► jobs row (status = queued)
                    │
                    ▼
              worker loops (N × claimJob ... FOR UPDATE SKIP LOCKED)
                    │
                    ├─ convert    file → blocks / Markdown (anydoc; .txt/.md read directly)
                    ├─ structure  native headings → section tree
                    ├─ review     optional LLM outline review (signals-gated)
                    ├─ chunk      enforce INDEXER_MAX_NODE_CHARS with chunk nodes
                    ├─ enrich     card (incl. language) + node summaries (LLM, required)
                    ├─ publish    documents + nodes in ONE Postgres transaction
                    ├─ complete   job status = done
                    └─ cleanup    delete docsJob/<jobKey>/
```

Readers (the MCP server) only see committed rows, so a document is either fully
replaced or untouched; there is no partial state.

## Running

```sh
bun run db:up                                                  # start dev Postgres (docker compose)
bun run src/index.ts indexer up --client OpenAI --model gpt-4o-mini
```

The root `src/index.ts` is the `alexandria` CLI. Link it once with `bun link` to
use the `alexandria` command directly:

```sh
bun link
alexandria indexer up --client OpenAI --model gpt-4o-mini
alexandria indexer up --database-url postgres://postgres:postgres@127.0.0.1:5432/alexandria --client OpenAI --model gpt-4o-mini
```

CLI flags override environment variables (and `.env`); options not passed as flags
fall back to the existing environment/configuration:

| Flag | Env fallback | Default | Description |
| ---- | ------------ | ------- | ----------- |
| `--database-url <url>` | `DATABASE_URL` | — (required) | Postgres owner connection string. |
| `--model <id>` | `LLM_MODEL` | — (required) | LLM model for the document card (including detected language), optional outline review and node summaries. |
| `--client <name>` | `LLM_CLIENT` | `OpenAICompatible` | One of `OpenAI`, `OpenAICompatible`, `Anthropic`, `Google`, `Meta`. |
| `--base-url <url>` | `LLM_BASE_URL` | unset | LLM API base URL. Required for `OpenAICompatible`. |
| `--api-key <key>` | `LLM_API_KEY` | unset | LLM API key. Required for `OpenAICompatible`. |
| `--port <port>` | `INDEXER_PORT` | `3001` | HTTP port. |
| `--concurrency <n>` | `INDEXER_CONCURRENCY` | `3` | Concurrent document jobs processed by the worker (1–8). |
| `--auth-enabled` | `INDEXER_AUTH_ENABLED` | `false` | Require `Authorization: Bearer <key>` on API routes except `GET /health`. |
| `--auth-key <key>` | `INDEXER_API_KEY` | unset | Incoming API key accepted when auth is enabled. Required when auth is enabled. |
| `-h`, `--help` | | | Show the options for the command. |

`alexandria indexer up` starts the HTTP API and worker in the same process and stops
cleanly on `Ctrl+C` (`SIGINT`/`SIGTERM`). The remaining settings (OCR, file limits,
`INDEXER_MAX_NODE_CHARS`, `docsJob` dir, stale job threshold, ...) come from
environment variables.

Other scripts: `bun run dev` (CLI in watch mode), `bun run start` (`indexer up`),
`bun run dev-server-indexer` (runs `src/indexer/index.ts` directly).

Bun loads `.env` automatically. `DATABASE_URL` and the LLM configuration
(`LLM_MODEL`, plus the client/base URL/API key as needed) are required; everything
else has a default or disables a feature (see [Configuration](#configuration)).

If the indexer crashes while a job is `running`, the next startup requeues jobs that
are older than `INDEXER_STALE_JOB_MINUTES` (set it to `0` to requeue every running
job on startup) and cleans up abandoned directories in `docsJob`.

## HTTP API

Base URL defaults to `http://localhost:3001`.

### Authentication

API-key authentication is optional and disabled by default. Start the indexer
with `--auth-enabled` (or set `INDEXER_AUTH_ENABLED=true`) and provide a key
through `--auth-key <key>` or `INDEXER_API_KEY`. When enabled:

- Every route except `GET /health` requires `Authorization: Bearer <key>`.
- A missing, malformed or incorrect key returns `401 Unauthorized` with
  `WWW-Authenticate: Bearer realm="alexandria"` and body `{"error":"Unauthorized"}`.
- `GET /health` stays public for liveness checks and returns `200 {"ok":true}`.
- Startup fails immediately if auth is enabled without a non-empty key, or if
  the key contains whitespace/control characters.
- Keys are compared in constant time and never logged.

Add the header to API calls when auth is enabled; for example:

```sh
curl http://localhost:3001/collections \
  -H "Authorization: Bearer $INDEXER_API_KEY"
```

The `test/indexer-api.ts` helper automatically sends `Authorization: Bearer
$INDEXER_API_KEY` when `INDEXER_API_KEY` is set in its environment. Auth is
transport-level only (HTTP header); use TLS or a local/private network when
exposing the API remotely.

| Method   | Path                   | Purpose |
| -------- | ---------------------- | ------- |
| `GET`    | `/health`              | Liveness check. |
| `POST`   | `/collections`         | Create a collection. |
| `GET`    | `/collections`         | List collections with document counts. |
| `GET`    | `/collections/:id`     | Collection details with its document cards. |
| `PATCH`  | `/collections/:id`     | Rename a collection or change its description. |
| `DELETE` | `/collections/:id`     | Delete a collection and everything inside it. |
| `POST`   | `/jobs`                | Upload a document and enqueue it for indexing. |
| `GET`    | `/jobs/:id`            | Current job state. |
| `POST`   | `/jobs/:id/retry`      | Retry a failed job. |

Timestamps are serialized as ISO 8601 strings. JSON error responses always have an
`{ "error": string }` body unless noted otherwise.

A job object looks like this:

```json
{
  "id": 42,
  "collectionId": "contracts-2026",
  "docId": "vendor-agreement-a1b2c3d4",
  "sourceUri": "docsJob/0d6a3f0e-6e0b-4d6e-9d4b-2f1a7c8e9f10/source.pdf",
  "status": "queued",
  "attempts": 0,
  "error": null,
  "createdAt": "2026-12-22T15:04:05.123Z",
  "startedAt": null,
  "finishedAt": null
}
```

`status` is one of `queued`, `running`, `done` or `failed`.

### `GET /health`

Returns `200 { "ok": true }`.

### `POST /collections`

Creates a collection. Request body is JSON:

```json
{
  "id": "contracts-2026",
  "name": "Contracts 2026",
  "description": "Signed vendor and customer agreements."
}
```

| Field         | Type             | Required | Description |
| ------------- | ---------------- | -------- | ----------- |
| `id`          | string           | yes      | Stable collection id, 1–100 characters. Must start with a letter or digit and contain only letters, digits, `.`, `_` or `-` (slug style, e.g. `default`, `contracts-2026`). |
| `name`        | string           | yes      | Display name, 1–200 characters after trimming. |
| `description` | string \| null   | no       | Optional description, up to 4000 characters. Blank strings are stored as `null`. |

```sh
curl -X POST http://localhost:3001/collections \
  -H 'content-type: application/json' \
  -d '{"id":"contracts-2026","name":"Contracts 2026"}'
```

Success: `201 Created`

```json
{
  "collection": {
    "id": "contracts-2026",
    "name": "Contracts 2026",
    "description": "Signed vendor and customer agreements."
  }
}
```

| Status | When |
| ------ | ---- |
| `400`  | Invalid JSON, missing/invalid `id` or `name`, or invalid `description`. |
| `409`  | A collection with that `id` already exists. |
| `500`  | Database error. |

### `GET /collections`

Returns all collections sorted by name, each with its document count:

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

### `GET /collections/:id`

Returns the collection plus its document cards (`id`, `name`, `summary`,
`keywords`, `language`), sorted by name:

```json
{
  "collection": {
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
}
```

Returns `404` if the collection does not exist.

### `PATCH /collections/:id`

Updates `name` and/or `description`. Both fields are optional, but at least one must
be present. Send `"description": null` (or `""`) to clear the description.

```sh
curl -X PATCH http://localhost:3001/collections/contracts-2026 \
  -H 'content-type: application/json' \
  -d '{"name":"Legal Contracts","description":null}'
```

Success: `200` with `{ "collection": { id, name, description } }` (no documents list).

| Status | When |
| ------ | ---- |
| `400`  | Invalid JSON, no updatable fields, or invalid `name`/`description`. |
| `404`  | The collection does not exist. |

### `DELETE /collections/:id`

Deletes the collection and cascades to its documents (`documents` and `nodes`) and
its `jobs` rows. Any queued file still sitting in `docsJob` for those jobs becomes
an orphaned folder and is removed by the startup sweep.

Success: `204 No Content` with an empty body. Returns `404` if the collection does
not exist.

### `POST /jobs`

Enqueues a document for indexing. The request body must be `multipart/form-data`:

| Field          | Type   | Required | Description |
| -------------- | ------ | -------- | ----------- |
| `collectionId` | string | yes      | Id of an existing collection (create it with `POST /collections`). The collection is **not** created here. |
| `file`         | file   | yes      | Document to index. Must be non-empty and at most `INDEXER_MAX_FILE_BYTES`. |
| `docId`        | string | no       | Stable document id. If omitted, generated as `<filename-slug>-<8 hex chars>` (or `doc-<8 hex chars>` if the filename slug is empty). |

The file is staged atomically in `docsJob` first, then the job row is inserted. If
the insert fails, the staged folder is removed.

```sh
curl -X POST http://localhost:3001/jobs \
  -F collectionId=contracts-2026 \
  -F docId=vendor-agreement \
  -F file=@./agreement.pdf
```

Success: `202 Accepted`

```json
{
  "job": {
    "id": 42,
    "collectionId": "contracts-2026",
    "docId": "vendor-agreement",
    "sourceUri": "docsJob/0d6a3f0e-6e0b-4d6e-9d4b-2f1a7c8e9f10/source.pdf",
    "status": "queued",
    "attempts": 0,
    "error": null,
    "createdAt": "2026-12-22T15:04:05.123Z",
    "startedAt": null,
    "finishedAt": null
  },
  "sourceUri": "docsJob/0d6a3f0e-6e0b-4d6e-9d4b-2f1a7c8e9f10/source.pdf"
}
```

Errors (all have an `{ "error": string }` body):

| Status | When |
| ------ | ---- |
| `400`  | Body is not multipart; `collectionId` is missing; `file` is missing or empty. |
| `404`  | The collection does not exist. |
| `413`  | The file is larger than `INDEXER_MAX_FILE_BYTES`. |
| `500`  | Staging or enqueueing failed on the server (nothing is left half-written). |

Reusing a `docId` that already exists reindexes that document: in one transaction
its card is updated, its old nodes are deleted, and the new nodes are inserted. If
the `docId` belongs to another collection, the document is moved to the new
`collectionId`.

### `GET /jobs/:id`

Returns the current job state: `200 { "job": Job }`.

| Status | When |
| ------ | ---- |
| `400`  | `id` is not a positive integer. |
| `404`  | No job with that id. |

### `POST /jobs/:id/retry`

Manual retry for a failed job. No request body. Only jobs with status `failed` can
be retried; the job goes back to `queued` with `error` cleared and
`startedAt`/`finishedAt` set to `null`. The `attempts` counter is **not** reset, so
the next claim increments it.

Returns `200 { "job": Job }`.

| Status | When |
| ------ | ---- |
| `400`  | `id` is not a positive integer. |
| `404`  | No job with that id. |
| `409`  | The job exists but is not `failed` (`Job is <status>; only failed jobs can be retried`). |

The original file is still in `docsJob` for failed jobs, so once the cause is fixed
(for example, enabling hosted OCR) a retry just re-runs the pipeline.

## Pipeline

### 1. Convert (`convert.ts`)

- `.txt`, `.md` and `.markdown` are read directly as UTF-8.
- Structured formats go through [`@firecrawl/anydoc`](https://www.npmjs.com/package/@firecrawl/anydoc)'s
  `toDocument` document model: Word (`.doc/.docx/.docm`), PowerPoint
  (`.ppt/.pps/.pot/.pptx/.pptm/.ppsx/.ppsm`), Excel (`.xls/.xlsx/.xlsm/.xlsb`),
  OpenDocument (`.odt/.ods/.odp`), RTF (`.rtf`), EPUB (`.epub`) and CSV (`.csv`).
  The model is converted into format-agnostic blocks (headings plus content) and
  serialized deterministically to GitHub-Flavored Markdown (tables, lists, code
  blocks, quotes, links/images, footnotes, math, ...). Headings come from the
  document's own structure, so a paragraph that merely looks like `# heading` can
  never become a section heading.
- PDFs use `toMarkdown` because the document model does not cover them. Formats
  whose `toDocument` conversion reports `unsupported` also fall back to `toMarkdown`.
  Hosted OCR always uses the `toMarkdown` pipeline.
- Empty output is rejected as `malformed`.
- The file size is checked again before conversion (`tooLarge`).
- Scanned or image-only PDFs fail with `needsOcr` (including `pages` and `pageCount`).
  If `INDEXER_OCR=hosted`, the worker retries that PDF through Firecrawl Parse
  (`POST /v2/parse`) with the configured `parseMode`. Without hosted OCR the job
  fails with no external upload. Hosted OCR sends the whole PDF to Firecrawl.

### 2. Structure (`structure.ts`)

Converted blocks (structured formats) or Markdown (PDF, Markdown, text, fallback)
are parsed into a section tree:

- ATX headings (`#` to `######`) in Markdown, or native heading blocks from
  structured documents, become nodes with `structure` = `h1`..`h6`. Markdown
  headings inside fenced code blocks are ignored. Inline Markdown in heading text
  is stripped for the node `title`. Headings without any letter or digit
  (decorative separators such as `____` or `----`) are ignored; their following
  content stays with the current section or preamble.
- Each node's `text` is only its own body (up to the next heading of any level);
  child sections live in child nodes. Parent sections with no body of their own have
  `text: null`.
- Content before the first heading becomes a top-level `preamble` node, if non-empty.
- A document without headings becomes a single `document` node titled from the
  filename.
- `startIndex` / `endIndex` are 1-based line numbers in the converted Markdown.
- `tokenCount` is a rough estimate (`ceil(chars / 4)` over title + text).
- `\x00` and `\uFFFD` characters are removed before anything reaches Postgres.

#### Optional LLM tree review

`assessStructure` looks for generic, domain-agnostic signals that the generated
heading outline may not match the real document structure:

- flat heading distribution (at least 4 headings and 70% at one level);
- heading-only leaves (at least 2 and 12% of headings have no body or children);
- suspicious titles (empty, very long, sentence/clause-like endings, page numbers,
  decorative separators, list enumerations, trailing footnote markers);
- heading leaves whose body starts at item N > 1 of a numbered list continued
  from the preceding heading's body (list continuation);
- two or more level jumps between consecutive headings;
- PDF or OCR origin with at least 2 headings.

The review is format-agnostic: the same two-phase process runs for PDFs, Markdown,
text, DOCX and other structured documents whenever any signal fires. PDF and OCR
origin are just additional signals that gate the review; they do not change the
algorithm.

1. **Local classification (batched, parallel).** `reviewDocumentTree` sends heading
   candidates (title, current level, body preview, `hasBody`, `hasChildren` and
   generic list hints such as `bodyStartsListNumber` / `continuesListFrom`) to
   the configured LLM in batches (default up to 60 nodes or 30 000 input
   characters per request, with a few batches in flight at once) and asks for one
   action per candidate:
   - `heading` — a real heading;
   - `merge_previous` — a fragment of the previous heading's title (split title);
   - `body` — not a heading; demoted into the previous section's body text.
   Incidentally, deterministic high-confidence guards override the model and
   keep leaf candidates as `body` when their body continues the preceding
   numbered list (item N follows N-1), or when they are only a short label
   followed by a list (trailing punctuation or parenthetical number).
2. **Global leveling.** The filtered outline (only node ids, current levels and
   titles, without bodies or previews) is sent to the LLM so it can assign levels
   1–6 while seeing the whole document. If the outline exceeds the input budget
   it is processed in sequential windows that pass the currently open hierarchy
   as context, so later windows continue the same branch instead of restarting
   levels. Generic normalization then clamps levels, removes invalid level jumps,
   and demotes extra top-level resets when the first heading matches the document
   title.

A reviewed tree is accepted only if it is non-empty (when the original was) and
still contains every original title and body text. The pass is **best-effort**:
no candidates, an oversized prompt, LLM errors, unusable decisions or failed
validation leave the original tree untouched (logged as a warning) and never
fail the job.

#### Node-size limit and chunks

After the optional review, `chunkSectionTree` enforces the node-size invariant:
every persisted node's `text` is at most `INDEXER_MAX_NODE_CHARS` characters
(default 12000, minimum 200). Oversized bodies are split at Markdown block
boundaries (falling back to lines, then sentences/words; tables repeat headers and
code fences repeat delimiters):

- An oversized body on a heading node becomes ordered `chunk` children titled
  `<Title> (Part 1)`, `(Part 2)`, ...; the parent's own `text` becomes `null` and
  its real child sections follow the chunk children.
- For a document without headings (or a preamble without children), the oversized
  body becomes sibling `chunk` nodes `<Title> (Part 1)`, ... instead of the single
  node.

#### Stable node ids and flattening

Node ids are deterministic hashes of the structural path (ancestor titles plus
sibling occurrence); chunks additionally hash their text. Unchanged sections keep
their id across reindexing even if unrelated sections are added or removed, and
chunk citations follow the content.

Nodes are flattened to rows with `nodeId`, `parentId`, `position` (order among
siblings), `depth`, `title`, `summary`, `text`, `structure`, `startIndex`,
`endIndex`, `tokenCount`.

### 3. Enrich (`ai/gen.ts`)

LLM enrichment is **required** for the catalog card (including the detected
language) and the node summaries that make up the document outline/index. The
indexer refuses to start without a valid `LLM_MODEL` configuration (see `LLM_*`
below). The tree review pass above is the only best-effort LLM call.

- **Card**: `generateText` with structured output validated by `cardSchema` from
  `src/types/docs.ts` — `name` (short title), `summary` (2–4 sentences),
  `keywords` (5–10 terms, deduplicated, capped at 20) and `language` (main
  document language). The prompt gets the filename, detected title, up to 40
  outline lines (synthetic chunk nodes are skipped) and the first 6000 characters
  of Markdown. A card missing a name, summary or keywords is treated as an error.
- **Language**: the model returns an ISO 639-1 code (aliases such as `spa`/`eng`
  or region tags such as `es-MX` are normalized to two-letter lowercase codes;
  unknown values become `und`). The normalized language is persisted on the
  document card and drives full-text search.
- **Node summaries**: nodes that have their own text, plus parents whose body was
  split into synthetic chunks (summarized from the concatenated chunk text), are
  sent in batches (up to 8 nodes / ~12k characters per batch, max 4000 characters
  of text per node, up to 3 concurrent batches). Synthetic `chunk` nodes are not
  summarized, except in documents with no real headings where the chunks are the
  only content. The model must return one short summary per `nodeId`; if any node
  is left without a summary, the enrichment fails.
- Prompts ask the model to answer in the document's language and show the exact
  JSON shape expected (`{name, summary, keywords, language}` for the card,
  `{summaries: [{nodeId, summary}]}` for node summaries and
  `{decisions: [...]}` for tree review), so the model still returns the right
  structure when the provider ignores `response_format` schemas (the default for
  `OpenAICompatible`). Markdown code fences or prose around the JSON are stripped
  by an `extractJsonMiddleware` wrapper before validation.
- Set `LLM_STRUCTURED_OUTPUTS=true` with `OpenAICompatible` to send the full
  JSON schema in `response_format` (providers such as vLLM enforce it
  server-side and the AI SDK warning disappears).
- There is no deterministic fallback for the card or summaries and failures are
  never swallowed. Any such failure raises an `LlmEnrichmentError` (`llm` code):
  transient errors (network, timeouts, 408/409/429/5xx) are retried by the
  worker, while permanent errors (e.g. rejected API key or missing provider
  config) fail the job immediately. The document is only published after the card
  and every required node summary succeed.

### 4. Publish (`src/db/write.ts`)

`publishDocument` runs in a single transaction:

1. Upsert the `documents` row (card, keywords, `language`, `source_uri`,
   `source_hash`).
2. Delete the document's existing `nodes`.
3. Insert the new node tree; every node copies its document's `collection_id`
   and `language`, and `nodes.search_vector` is computed at publish time from
   that language (title weight A, summary weight B, body text unweighted).

`documents.search_vector` is a generated column over the card using
`alexandria_ts_config(language)` (name weight A, summary + keywords weight B).
`alexandria_ts_config` maps supported ISO 639-1 codes (`ar`, `ca`, `da`, `de`,
`el`, `en`, `es`, `et`, `eu`, `fi`, `fr`, `ga`, `hi`, `hu`, `hy`, `id`, `it`,
`lt`, `ne`, `nl`, `no`/`nb`/`nn`, `pt`, `ro`, `ru`, `sr`, `sv`, `ta`, `tr`, `yi`)
to Postgres text-search configurations and falls back to `simple` for `und` or
unsupported languages. Reindex documents created before this feature to detect
their language.

Full-text indexes use `btree_gin` so equality filters share a GIN index with the
text vector: `documents_search_idx` is `(collection_id, language, search_vector)`
and `nodes_search_idx` is `(collection_id, language, doc_id, search_vector)`.
Collection search fans out by the distinct languages present in the collection,
so each query term is a stable per-language expression and Postgres can use the
composite index instead of scanning all nodes.

### 5. Complete and clean up (`worker.ts`)

After the transaction commits, the job is marked `done` and the
`docsJob/<jobKey>/` folder is deleted. If deleting the folder fails, the document is
still published and a warning is logged; the leftover folder is swept later.

## Job failures and retries

When a job fails, `jobs.status` becomes `failed`, `jobs.error` stores
`<code>: <message>` (truncated to 4000 characters), and the `docsJob` folder is
kept with a `failed.json` marker for inspection.

| Code | Meaning | Automatic retry? |
| ---- | ------- | ---------------- |
| `needsOcr` | PDF has scanned/image-only pages and hosted OCR is disabled. | no |
| `encrypted` | Password-protected or encrypted file. | no |
| `unsupported` | Unknown or unsupported format. | no |
| `malformed` | No extractable content / unusable file. | no |
| `missingPart` | Required part is missing from the file. | no |
| `resourceLimit` | anydoc safety limit exceeded (size/depth/nodes). | no |
| `tooLarge` | File exceeds `INDEXER_MAX_FILE_BYTES`. | no |
| `io` | File could not be read. | yes |
| `hosted` | Firecrawl Parse call failed (network, timeout, 5xx, ...). API key rejected, out of credits and invalid parse mode are treated as permanent. | transient failures only |
| `llm` | Card or node summary generation failed or returned incomplete output (outline review failures never fail the job). Provider config errors and 4xx responses (except 408/409/429) are permanent. | transient failures only |
| `invalidSourceUri` / `missingSource` / `invalidMeta` | `docsJob` source is malformed or missing. | no |
| `indexer` | Any other unexpected error. | no |

Automatic retry rules:

- On claim, `attempts` is incremented by 1. A retryable failure puts the job back
  to `queued` (with the error message kept on the row) as long as
  `attempts < 3`. The claim increments `attempts` again, so up to 3 attempts total.
- Non-retryable failures mark the job `failed` immediately.
- There is no backoff; the queued job is picked up on the next poll.
- Manual retry via `POST /jobs/:id/retry` gives a failed job another attempt
  regardless of how many attempts it already has.

## `docsJob` directory

Postgres `jobs` is the source of truth for queue state; `docsJob` is the durable
staging area for the original bytes. Default location:
`~/.local/share/alexandria/docsJob` (or `$XDG_DATA_HOME/alexandria/docsJob`),
overridable with `DOCS_JOB_DIR`.

```
docsJob/
├── .tmp/
│   └── <jobKey>/                  # staging while an upload is being written
└── <jobKey>/                      # <jobKey> is a UUID generated on upload
    ├── source.<ext>               # original file, lowercased extension (.bin if none/suspicious)
    ├── meta.json
    └── failed.json                # only present while the job is failed
```

`meta.json`:

```json
{
  "docId": "vendor-agreement",
  "collectionId": "contracts-2026",
  "originalName": "Vendor Agreement.pdf",
  "sha256": "9f2c...",
  "size": 48123,
  "enqueuedAt": "2026-12-22T15:04:05.123Z"
}
```

`failed.json`:

```json
{
  "code": "needsOcr",
  "message": "needsOcr: pages 1 of 3 need OCR (page 1 of 3 needs OCR)",
  "attempts": 1,
  "failedAt": "2026-12-22T15:04:07.456Z"
}
```

`jobs.source_uri` is `docsJob/<jobKey>/source.<ext>`. Only that relative form is
accepted; path traversal (`..`, absolute paths, extra slashes) is rejected with
`invalidSourceUri`.

Consistency and cleanup:

- **Enqueue**: write `source.<ext>` and `meta.json` under `.tmp/<jobKey>/`, `rename`
  the folder to `<jobKey>/`, then insert the `jobs` row. If the insert fails the
  folder is deleted.
- **Worker**: resolves `source_uri` against `docsJob` and reads `meta.json` for the
  original name and SHA-256; on success it deletes the folder. On crash mid-job, the job is requeued on startup and
  reprocessed; `publishDocument` is idempotent, so no duplicates are created.
- **Startup sweep** (`recoverStaleJobs`):
  - requeues stale `running` jobs;
  - removes `.tmp/*` entries older than 24 hours;
  - removes `docsJob/<jobKey>/` folders older than 1 hour that are not referenced
    by any `queued`, `running` or `failed` job (for example, leftovers from a crash
    before enqueue, a failed cleanup after `done`, or jobs deleted with their
    collection).
- Failed folders are kept until a manual retry succeeds or someone removes them.

## Configuration

All variables are read from the environment (`.env` is loaded by Bun). When
starting through the CLI, flags such as `--database-url`, `--model` or `--port`
override the matching variable.

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `DATABASE_URL` | — (required) | Postgres owner connection (read/write). Used by the indexer. |
| `INDEXER_PORT` | `3001` | HTTP port. |
| `INDEXER_AUTH_ENABLED` | `false` | Set to `true` to require `Authorization: Bearer <key>` on all API routes except `GET /health`. |
| `INDEXER_API_KEY` | unset | Incoming API key accepted when auth is enabled (required in that case). Must not contain whitespace. |
| `INDEXER_MAX_FILE_BYTES` | `52428800` (50 MiB) | Maximum upload/converted file size. The HTTP body limit adds 1 MiB for multipart overhead. |
| `INDEXER_MAX_NODE_CHARS` | `12000` | Maximum characters of a node's own body before it is split into `chunk` children (minimum 200). Matches the default `max_chars` of `read_section`. |
| `INDEXER_STALE_JOB_MINUTES` | `10` | Running jobs older than this are requeued on startup. `0` requeues every running job. |
| `INDEXER_CONCURRENCY` | `3` | Number of worker loops (concurrent document jobs) in this process, 1–8. Each job can issue several LLM requests, so raise it with care for provider rate limits. |
| `INDEXER_POLL_MS` | `1000` | Idle poll interval of each worker loop. |
| `DOCS_JOB_DIR` | `~/.local/share/alexandria/docsJob` | Local staging directory. `~` is expanded. |
| `LLM_MODEL` | — (required) | Model id used for document cards (including detected language), outline review and node summaries. |
| `LLM_CLIENT` | `OpenAICompatible` | One of `OpenAI`, `OpenAICompatible`, `Anthropic`, `Google`, `Meta`. |
| `LLM_BASE_URL` | unset | Base URL. Required for `OpenAICompatible`. |
| `LLM_API_KEY` | unset | API key. Required for `OpenAICompatible`; optional/pass-through for the SDK clients. |
| `LLM_STRUCTURED_OUTPUTS` | `false` | For `OpenAICompatible`: set to `true` when the server supports `response_format` with JSON schema (e.g. vLLM). |
| `INDEXER_OCR` | unset (reject) | Set to `hosted` to send scanned PDFs to Firecrawl Parse. `off`/`false`/`reject` or unset keeps the default rejection. |
| `INDEXER_OCR_PARSE_MODE` | `auto` | `auto` (text, fall back to OCR), `fast` (text only), `ocr` (OCR every page). |
| `FIRECRAWL_API_KEY` | unset | Optional key for Firecrawl Parse (keyless works with lower limits). |
| `FIRECRAWL_API_URL` | unset | Optional override for the Firecrawl Parse API base URL. |

Missing or invalid values (missing `LLM_MODEL`, non-integer ports, unknown client,
`LLM_CLIENT=OpenAICompatible` without base URL/key, `INDEXER_AUTH_ENABLED=true`
without `INDEXER_API_KEY`, bad `INDEXER_OCR_PARSE_MODE`, ...) make the process
exit on startup with a clear error.

## Database integration

The indexer uses the owner connection (`DATABASE_URL`) and touches:

- `jobs`: queue state (`queued` → `running` → `done` / `failed`), claimed FIFO by
  `(created_at, id)` with `FOR UPDATE SKIP LOCKED`. `doc_id` has no FK because the
  document does not exist yet. Deleting a collection cascades to its jobs.
- `documents`: upserted in `publishDocument` with `language` and the card;
  `source_uri` points at the `docsJob` file that was processed and `source_hash`
  is its SHA-256. `search_vector` is a generated column using the row's language.
- `nodes`: fully replaced on each publish with the section tree; each node copies
  `collection_id` and `language` from its document for scoped search, and
  `search_vector` is computed in `publishDocument` with the document language.
- `collections`: created, listed, updated and deleted through the `/collections`
  endpoints; also read by `POST /jobs` to validate `collectionId`. Deleting a
  collection cascades to its documents, nodes and jobs.

Schema and migrations:

- Fresh databases: apply `db/schema.sql` as the owner, then `db/roles.sql` to
  create the read-only MCP role.
- Databases created before language-aware search: run the migration once as the
  owner, then re-apply `db/roles.sql` (or grant execute) so the reader role can
  call the helper function:

  ```sh
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_language_and_search.sql
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/roles.sql
  ```

  The migration enables `btree_gin`, adds `documents.language` (existing rows
  default to `und`), rebuilds `documents.search_vector` with
  `alexandria_ts_config`, adds `nodes.collection_id`/`nodes.language`, converts
  `nodes.search_vector` to a regular column, backfills node vectors and scope
  columns from each document, and creates the composite GIN indexes. Existing
  documents search with `simple` until reindexed.

Concurrency notes:

- `startWorker` runs `INDEXER_CONCURRENCY` worker slots in the same process
  (default `3`, maximum `8`; set with `--concurrency <n>` or
  `INDEXER_CONCURRENCY`). Each slot processes one job at a time; as soon as it
  finishes, that slot immediately claims the next FIFO queued job without
  waiting for the other slots or for the next poll. `claimJob` hands different
  jobs to each slot via `FOR UPDATE SKIP LOCKED`. `POST /jobs` wakes idle slots
  immediately after enqueueing.
- Concurrency overlaps I/O waits (LLM calls, hosted OCR), not CPU: file
  conversion (`anydoc`) still runs on the single JS thread. Each in-flight job
  can issue several LLM requests (card, summary batches, outline review), so keep
  the value modest with rate-limited providers.
- `claimJob` never claims a job whose `doc_id` already has a `running` job; claims
  for the same document are serialized with a transaction advisory lock. Two jobs
  for the same document therefore do not run concurrently (the second waits until
  the first finishes and is picked up on a later poll).
- `stop()` stops claiming new jobs and waits for in-flight jobs to finish before
  the database is closed (`Ctrl+C` drains the worker).
- Multiple processes can also claim different jobs safely thanks to
  `SKIP LOCKED`, but recovery still uses `started_at` without a heartbeat: a job
  legitimately running longer than `INDEXER_STALE_JOB_MINUTES` could be requeued
  by another process starting up. Prefer one process with `--concurrency`.
- `POST /jobs` and the workers are decoupled: the HTTP handler only stages the
  file and inserts the job, so uploads return immediately.

## Code layout

| File | Responsibility |
| ---- | -------------- |
| `index.ts` | Hono app and `/collections` + `/jobs` endpoints. Exports `createApp` for tests and `startIndexer` (recovery, worker, server, `stop()`). Also runs standalone via `import.meta.main`. |
| `config.ts` | Environment parsing and defaults. |
| `docsJob.ts` | Staging, resolving `source_uri`, `failed.json`, cleanup helpers. |
| `convert.ts` | File → anydoc document model / blocks / Markdown, deterministic block serializer, error classification, hosted OCR options. |
| `structure.ts` | Native heading / Markdown parsing, structure assessment, LLM review application, size chunking, stable node ids, flattening to `PublishNode[]`. |
| `ai/providers.ts` | `getProvider` factory for the supported LLM clients and `LlmConfig`. |
| `ai/model.ts` | `createModel` wrapper (JSON extraction middleware), LLM error classification and `LlmEnrichmentError`. |
| `ai/gen.ts` | Tree review, language normalization, card generation (including detected language), node summaries. |
| `worker.ts` | Job processing (convert → parse → review → chunk → enrich → publish), retries, startup recovery, polling worker pool (concurrency, graceful drain). Exports `processNextJob`, `processDocumentJob`, `recoverStaleJobs`, `startWorker`. |

Shared types live in `src/types/`:

| File | Contents |
| ---- | -------- |
| `docs.ts` | Zod schemas (`cardSchema` includes `language`, `collectionSchema`, `nodeSchema`) and compact document/outline/section/search/publish types. |
| `auth.ts` | `ApiKeyAuthConfig` for optional API-key auth (shared with the MCP server). |
| `indexer.ts` | Jobs, indexer config/runtime, conversion blocks/results, `docsJob`, structure assessment/parser/chunking and worker types. |
| `ai.ts` | `Clients`, `LlmConfig`, provider, card/summary and tree-review types. |
| `cli.ts` | CLI flag and parse result types. |

Reusable helpers live in `src/utils/`:

| File | Contents |
| ---- | -------- |
| `errors.ts` | `messageOf` and `isUniqueViolation`. |
| `text.ts` | `slugify`, `sanitizeForDb`, `truncate`. |
| `async.ts` | `mapWithConcurrency`. |
| `auth.ts` | Optional API-key config loading, Bearer token extraction and constant-time key comparison (shared with the MCP server). |
| `path.ts` | `expandHome`. |

Indexer-only helpers live in `src/indexer/utils/`:

| File | Contents |
| ---- | -------- |
| `ids.ts` | `generateDocId`, `parseJobId`. |
| `http.ts` | `readJsonObject`. |
| `tokens.ts` | `estimateTokens`. |
