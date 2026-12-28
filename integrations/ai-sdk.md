# Vercel AI SDK

The [AI SDK](https://ai-sdk.dev) can connect to Alexandria's MCP server with
`@ai-sdk/mcp` and expose the seven read-only tools to `generateText`, `streamText`
or an agent. Any AI SDK language model works; the example below uses
`@ai-sdk/openai-compatible` so it runs against vLLM or any other OpenAI-compatible
endpoint.

## Prerequisites

1. Postgres is running with at least one indexed document and the Alexandria MCP
   server is running (default `http://127.0.0.1:3002/mcp`):

   ```sh
   bun run db:up
   bun run start-mcp
   ```

   See [OpenCode](opencode.md#prerequisites) for a quick `curl` check that the
   MCP endpoint responds.

2. In the application that will use the AI SDK, install the packages:

   ```sh
   bun add ai @ai-sdk/mcp @ai-sdk/openai-compatible
   ```

3. Use a model that supports tool calling. For the OpenAI-compatible provider set:

   ```sh
   export LLM_BASE_URL=http://127.0.0.1:11434/v1   # include /v1
   export LLM_API_KEY=dummy                         # required by the provider client
   export LLM_MODEL=your-tool-calling-model
   export ALEXANDRIA_MCP_URL=http://127.0.0.1:3002/mcp
   # Optional: set to the server's MCP_API_KEY when the server uses --auth-enabled
   # export MCP_API_KEY=your-mcp-api-key
   ```

## Complete example

Save this as `alexandria-agent.ts` and run it with `bun run alexandria-agent.ts`:

```ts
import { createMCPClient } from "@ai-sdk/mcp";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, stepCountIs } from "ai";

const provider = createOpenAICompatible({
  name: "my-provider",
  apiKey: process.env.LLM_API_KEY ?? "dummy",
  baseURL: process.env.LLM_BASE_URL ?? "http://127.0.0.1:11434/v1",
});

const mcpApiKey = process.env.MCP_API_KEY;

const mcpClient = await createMCPClient({
  transport: {
    type: "http",
    url: process.env.ALEXANDRIA_MCP_URL ?? "http://127.0.0.1:3002/mcp",
    ...(mcpApiKey ? { headers: { Authorization: `Bearer ${mcpApiKey}` } } : {}),
  },
});

try {
  // Discovers all seven Alexandria tools with their input schemas.
  const tools = await mcpClient.tools();

  const { text, steps } = await generateText({
    model: provider(process.env.LLM_MODEL ?? "your-tool-calling-model"),
    system:
      "You answer questions using the Alexandria document index. " +
      "Start with list_collections, then get_collection and find_in_collection to locate material. " +
      "Use get_document_outline (with depth/max_nodes) and read_section (with max_chars) to read. " +
      "Use find_documents and find_in_document for narrower searches.",
    prompt: "Which documents are in Alexandria? Summarize the most relevant one.",
    tools,
    stopWhen: stepCountIs(10),
  });

  console.log(text);
  for (const step of steps) {
    for (const call of step.toolCalls) {
      console.log("tool call:", call.toolName);
    }
  }
} finally {
  await mcpClient.close();
}
```

Key points:

- `transport: { type: "http", url }` uses Streamable HTTP, the transport Alexandria
  serves at `/mcp`. No headers or OAuth are needed for the local endpoint unless
  the server was started with `--auth-enabled`; in that case set `MCP_API_KEY`
  and the example adds `Authorization: Bearer <key>` on every MCP request
  (including `initialize`, `tools/list` and `tools/call`). Alexandria uses a
  static API key, not OAuth, so do not configure an `authProvider`.
- `stopWhen: stepCountIs(10)` lets the model call several tools in sequence (for
  example `list_collections` → `get_collection` → `find_in_collection` →
  `read_section`, or `get_document_outline` with `depth`/`max_nodes` to browse a
  tree). Without a loop condition, `generateText` stops after the first tool call.
- Responses are compact: document cards include the detected `language`, outline
  nodes omit null optionals and document metadata, `get_document_outline` reports
  `total`/`truncated`, `read_section` reports `textLength`/`truncated`, and search
  hits carry a short `snippet` (matches marked with `**`) plus an ancestor `path`
  instead of full text.
- Search tools (`find_documents`, `find_in_document`, `find_in_collection`) are
  language-aware and use the document's detected language for stemming.
- Always close the client with `mcpClient.close()` when the request finishes.
- For streaming, pass the same `tools` to `streamText` and close the client in
  its `onEnd` callback.

## Typed tools (optional)

With `mcpClient.tools()` each tool returns the raw MCP `CallToolResult`
(`content` plus `structuredContent`). To get typed inputs and outputs, pass Zod
schemas — only the tools you list are exposed:

```ts
import * as z from "zod";

const tools = await mcpClient.tools({
  schemas: {
    list_collections: {
      inputSchema: z.object({}),
      outputSchema: z.object({
        collections: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            description: z.string().nullable(),
            documentCount: z.number(),
          }),
        ),
      }),
    },
    // Add the other tools you need: get_collection (cards include language),
    // get_document_outline (optional depth/max_nodes), read_section (optional
    // max_chars), find_documents, find_in_document and find_in_collection.
  },
});
```

## Using another provider

Replace `createOpenAICompatible` with any AI SDK provider (for example
`@ai-sdk/openai` or `@ai-sdk/anthropic`). The MCP client and tools code stay the
same. If the provider supports structured outputs, `supportsStructuredOutputs:
true` can be passed to `createOpenAICompatible`; it is unrelated to MCP tool
calling.

## Remote or deployed apps

The example assumes the app runs on the same machine as the MCP server. If the
app runs elsewhere (for example deployed to Vercel), expose the MCP server on a
reachable URL, start it with `--auth-enabled` and a strong `MCP_API_KEY` (or set
`MCP_AUTH_ENABLED=true` + `MCP_API_KEY`), set
`MCP_HOST`/`MCP_ALLOWED_HOSTS`/`MCP_ALLOWED_ORIGINS` on the server, and point
`ALEXANDRIA_MCP_URL` and `MCP_API_KEY` at it. Do not expose the server publicly
without authentication and network access controls.

## Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| `ECONNREFUSED` creating the MCP client | MCP server is not running or the URL/port is wrong. Start `bun run start-mcp` and check `ALEXANDRIA_MCP_URL`. |
| `401` / `Unauthorized` from the MCP endpoint | The server runs with `--auth-enabled` / `MCP_AUTH_ENABLED=true`; set `MCP_API_KEY` in the app's environment to the same key configured on the server (`MCP_API_KEY` or `--auth-key`). |
| `403` or host/origin rejection | Use `127.0.0.1` or `localhost`; for remote hosts configure the MCP server allowlists. |
| Model answers without calling tools | The model/provider does not support tool calling, or the system prompt did not make the request clear. |
| Only one tool call happens | Missing `stopWhen` loop condition. |
| Tool results look like raw MCP content | Expected with `tools()`; use `schemas` with `outputSchema` for typed results. |

## References

- [AI SDK MCP tools](https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools)
- [MCP tools cookbook for Node.js](https://ai-sdk.dev/cookbook/node/mcp-tools)
- [OpenAI-compatible providers](https://ai-sdk.dev/providers/openai-compatible-providers)
- [Alexandria MCP server](../src/mcp/README.md)
