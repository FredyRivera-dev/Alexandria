# OpenAI

The official [OpenAI SDK](https://developers.openai.com/api/docs/sdks/openai) can connect to Alexandria's read-only MCP server in two ways:

1. **Local client-side MCP bridge** — the app calls the MCP server directly and forwards the discovered tools to the OpenAI Responses API as `function` tools. This is the simplest setup for a local Alexandria server.
2. **Remote MCP tool** — the model calls the MCP server through OpenAI's hosted MCP connector. This requires a public `https://` MCP URL (or a Secure MCP Tunnel for a local server), and is not suitable for `127.0.0.1`.

Both modes use the same [Streamable HTTP](http://127.0.0.1:3002/mcp) endpoint and the same seven read-only tools.

## Prerequisites

1. Postgres is running with at least one indexed document and the Alexandria MCP server is running (default `http://127.0.0.1:3002/mcp`):

   ```sh
   bun run db:up
   bun run start-mcp
   ```

   The indexer itself does not need to be running.

2. Verify the endpoint responds:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' \
     -X POST http://127.0.0.1:3002/mcp \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

   A `200` means the server is ready. If the server was started with `--auth-enabled`, add `-H "Authorization: Bearer $MCP_API_KEY"`; without the key the endpoint returns `401`.

3. Install the OpenAI SDK and, for the local bridge, the official MCP client:

   ```sh
   # TypeScript / Bun
   bun add openai @modelcontextprotocol/client

   # Python 3.11+
   pip install openai mcp httpx2

   # Go
   go get github.com/openai/openai-go/v3@latest github.com/modelcontextprotocol/go-sdk@latest
   ```

   Set `OPENAI_API_KEY` (and `OPENAI_MODEL` if you want a non-default model). `OPENAI_BASE_URL` can be used only for OpenAI-compatible services — see [OpenAI-compatible providers](openai-compatible.md).

## Local client-side MCP bridge

This is the recommended setup for a local Alexandria server. The app discovers the tools with the MCP client, exposes them as `function` tools to the Responses API, and calls the MCP server itself.

### TypeScript

Save as `openai-local.ts` and run with `bun run openai-local.ts`:

```ts
import OpenAI from "openai";
import type {
  FunctionTool,
  ResponseFunctionToolCall,
  ResponseInputItem,
  ResponseOutputItem,
} from "openai/resources/responses/responses";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const SYSTEM_PROMPT =
  "You answer questions using the Alexandria document index. " +
  "Start with list_collections, then get_collection and find_in_collection to locate material. " +
  "Use get_document_outline and read_section to read. " +
  "Use find_documents and find_in_document for narrower searches. " +
  "Cite document names and section titles.";

const mcpApiKey = process.env.MCP_API_KEY;
const mcp = new Client({ name: "alexandria-openai-example", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL(process.env.ALEXANDRIA_MCP_URL ?? "http://127.0.0.1:3002/mcp"),
  mcpApiKey
    ? { requestInit: { headers: { Authorization: `Bearer ${mcpApiKey}` } } }
    : undefined,
);

await mcp.connect(transport);
try {
  const { tools: mcpTools } = await mcp.listTools();
  const tools: FunctionTool[] = mcpTools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description ?? "",
    parameters: tool.inputSchema as Record<string, unknown>,
    strict: false,
  }));

  const openai = new OpenAI();
  const input: ResponseInputItem[] = [
    {
      role: "user",
      content:
        process.env.QUESTION ??
        "Which documents are in Alexandria? Summarize the most relevant one.",
    },
  ];

  for (let step = 0; step < 10; step++) {
    const response = await openai.responses.create({
      model: process.env.OPENAI_MODEL ?? "gpt-6.3-astra",
      instructions: SYSTEM_PROMPT,
      input,
      tools,
    });

    const calls = response.output.filter(
      (item): item is ResponseFunctionToolCall => item.type === "function_call",
    );
    if (calls.length === 0) {
      console.log(response.output_text);
      break;
    }

    input.push(...(response.output as ResponseOutputItem[] as ResponseInputItem[]));
    for (const call of calls) {
      console.log("tool call:", call.name);
      const result = await mcp.callTool({
        name: call.name,
        arguments: JSON.parse(call.arguments) as Record<string, unknown>,
      });
      input.push({
        type: "function_call_output",
        call_id: call.call_id,
        output: JSON.stringify(result.structuredContent ?? result.content),
      });
    }
  }
} finally {
  await mcp.close();
}
```

### Python

Save as `openai_local.py` and run with `python openai_local.py`:

```python
import asyncio
import json
import os
from typing import Any

import httpx2
from mcp import ClientSession
from mcp.types import CallToolResult
from mcp.client.streamable_http import streamable_http_client
from openai import AsyncOpenAI
from openai.types.responses import FunctionToolParam

SYSTEM_PROMPT = (
    "You answer questions using the Alexandria document index. "
    "Start with list_collections, then get_collection and find_in_collection to locate material. "
    "Use get_document_outline and read_section to read. "
    "Use find_documents and find_in_document for narrower searches. "
    "Cite document names and section titles."
)


def serialize_tool_result(result: CallToolResult) -> str:
    if result.structured_content is not None:
        return json.dumps(result.structured_content, default=str)
    return "\n".join(
        block.text for block in result.content if block.type == "text"
    )


async def main() -> None:
    mcp_headers = {}
    if mcp_api_key := os.getenv("MCP_API_KEY"):
        mcp_headers["Authorization"] = f"Bearer {mcp_api_key}"

    async with httpx2.AsyncClient(headers=mcp_headers) as http_client:
        mcp_url = os.getenv("ALEXANDRIA_MCP_URL", "http://127.0.0.1:3002/mcp")
        async with streamable_http_client(mcp_url, http_client=http_client) as (
            read_stream,
            write_stream,
        ):
            async with ClientSession(read_stream, write_stream) as mcp_client:
                await mcp_client.initialize()
                tools_result = await mcp_client.list_tools()
                tools: list[FunctionToolParam] = [
                    {
                        "type": "function",
                        "name": tool.name,
                        "description": tool.description or "",
                        "parameters": tool.input_schema,
                        "strict": False,
                    }
                    for tool in tools_result.tools
                ]

                async with AsyncOpenAI() as openai:
                    input_items: list[Any] = [
                        {
                            "role": "user",
                            "content": os.getenv("QUESTION")
                            or "Which documents are in Alexandria? Summarize the most relevant one.",
                        }
                    ]

                    for _ in range(10):
                        response = await openai.responses.create(
                            model=os.getenv("OPENAI_MODEL", "gpt-6.3-astra"),
                            instructions=SYSTEM_PROMPT,
                            input=input_items,
                            tools=tools,
                        )

                        calls = [
                            item
                            for item in response.output
                            if item.type == "function_call"
                        ]
                        if not calls:
                            print(response.output_text)
                            break

                        input_items.extend(response.output)
                        for call in calls:
                            print("tool call:", call.name)
                            arguments = json.loads(call.arguments) if call.arguments else {}
                            result = await mcp_client.call_tool(call.name, arguments)
                            input_items.append(
                                {
                                    "type": "function_call_output",
                                    "call_id": call.call_id,
                                    "output": serialize_tool_result(result),
                                }
                            )


if __name__ == "__main__":
    asyncio.run(main())
```

### Go

Save as `openai_local.go` and run with `go run openai_local.go`:

```go
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/responses"
)

const systemPrompt = "You answer questions using the Alexandria document index. " +
	"Start with list_collections, then get_collection and find_in_collection to locate material. " +
	"Use get_document_outline and read_section to read. " +
	"Use find_documents and find_in_document for narrower searches. " +
	"Cite document names and section titles."

type bearerTransport struct {
	base  http.RoundTripper
	token string
}

func (t bearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.Header.Set("Authorization", "Bearer "+t.token)
	return t.base.RoundTrip(clone)
}

func mcpHTTPClient() *http.Client {
	client := &http.Client{}
	if key := os.Getenv("MCP_API_KEY"); key != "" {
		client.Transport = bearerTransport{base: http.DefaultTransport, token: key}
	}
	return client
}

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func serializeToolResult(result *mcp.CallToolResult) string {
	if result.StructuredContent != nil {
		if data, err := json.Marshal(result.StructuredContent); err == nil {
			return string(data)
		}
	}
	parts := make([]string, 0, len(result.Content))
	for _, block := range result.Content {
		if text, ok := block.(*mcp.TextContent); ok {
			parts = append(parts, text.Text)
		}
	}
	return strings.Join(parts, "\n")
}

func appendOutputItems(input []responses.ResponseInputItemUnionParam, output []responses.ResponseOutputItemUnion) []responses.ResponseInputItemUnionParam {
	for _, item := range output {
		switch value := item.AsAny().(type) {
		case responses.ResponseOutputMessage:
			param := value.ToParam()
			input = append(input, responses.ResponseInputItemUnionParam{OfOutputMessage: &param})
		case responses.ResponseFunctionToolCall:
			param := value.ToParam()
			input = append(input, responses.ResponseInputItemUnionParam{OfFunctionCall: &param})
		}
	}
	return input
}

func main() {
	ctx := context.Background()
	mcpClient := mcp.NewClient(&mcp.Implementation{Name: "alexandria-openai-example", Version: "1.0.0"}, nil)
	session, err := mcpClient.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   envOr("ALEXANDRIA_MCP_URL", "http://127.0.0.1:3002/mcp"),
		HTTPClient: mcpHTTPClient(),
	}, nil)
	must(err)
	defer session.Close()

	toolsResult, err := session.ListTools(ctx, nil)
	must(err)
	tools := make([]responses.ToolUnionParam, 0, len(toolsResult.Tools))
	for _, tool := range toolsResult.Tools {
		schema, _ := tool.InputSchema.(map[string]any)
		if schema == nil {
			schema = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		toolParam := responses.ToolParamOfFunction(tool.Name, schema, false)
		toolParam.OfFunction.Description = openai.String(tool.Description)
		tools = append(tools, toolParam)
	}

	openaiClient := openai.NewClient()
	input := []responses.ResponseInputItemUnionParam{
		responses.ResponseInputItemParamOfMessage(
			envOr("QUESTION", "Which documents are in Alexandria? Summarize the most relevant one."),
			responses.EasyInputMessageRoleUser,
		),
	}
	model := envOr("OPENAI_MODEL", "gpt-6.3-astra")

	for step := 0; step < 10; step++ {
		response, err := openaiClient.Responses.New(ctx, responses.ResponseNewParams{
			Model:        model,
			Instructions: openai.String(systemPrompt),
			Input:        responses.ResponseNewParamsInputUnion{OfInputItemList: input},
			Tools:        tools,
		})
		must(err)

		var calls []responses.ResponseFunctionToolCall
		for _, item := range response.Output {
			if call, ok := item.AsAny().(responses.ResponseFunctionToolCall); ok {
				calls = append(calls, call)
			}
		}
		if len(calls) == 0 {
			fmt.Println(response.OutputText())
			break
		}

		input = appendOutputItems(input, response.Output)
		for _, call := range calls {
			fmt.Println("tool call:", call.Name)
			args := map[string]any{}
			if call.Arguments != "" {
				must(json.Unmarshal([]byte(call.Arguments), &args))
			}
			result, err := session.CallTool(ctx, &mcp.CallToolParams{
				Name:      call.Name,
				Arguments: args,
			})
			must(err)
			outputParam := responses.ResponseInputItemFunctionCallOutputParam{
				Output: responses.ResponseInputItemFunctionCallOutputOutputUnionParam{
					OfString: openai.String(serializeToolResult(result)),
				},
				CallID: openai.String(call.CallID),
			}
			input = append(input, responses.ResponseInputItemUnionParam{OfFunctionCallOutput: &outputParam})
		}
	}
}
```

Key points:

- The MCP client sends `Authorization: Bearer <key>` on every request only when `MCP_API_KEY` is set. Alexandria uses a static API key, not OAuth; do not configure an OAuth flow for the MCP endpoint.
- `strict: false` keeps client-side tool schemas permissive (the SDKs only need a JSON object).
- The loop is bounded to 10 iterations; without a loop, the first `function_call` would never be executed.
- Responses are compact: search hits carry short `snippet`s (with `**` matches) and an ancestor `path`, document cards include `language`, and `get_document_outline` reports `truncated`/`total`.

### Remote MCP tool

Use the hosted MCP connector when OpenAI — not your app — should call the server. The minimum requirement is a **public `https://` MCP URL**; `http://127.0.0.1:3002/mcp` is rejected by the OpenAI connector. If the MCP server must stay local, use [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/tools-connectors-mcp) and pass `tunnel_id` instead of `server_url`; or use the local bridge above.

#### TypeScript

```ts
import OpenAI from "openai";

const SYSTEM_PROMPT =
  "You answer questions using the Alexandria document index. " +
  "Start with list_collections, then get_collection and find_in_collection to locate material.";

const openai = new OpenAI();
const mcpApiKey = process.env.MCP_API_KEY;
const publicMcpUrl = process.env.ALEXANDRIA_PUBLIC_MCP_URL;
if (!publicMcpUrl) throw new Error("Set ALEXANDRIA_PUBLIC_MCP_URL to a public https:// MCP URL");

const response = await openai.responses.create({
  model: process.env.OPENAI_MODEL ?? "gpt-6.3-astra",
  instructions: SYSTEM_PROMPT,
  input:
    process.env.QUESTION ??
    "Which documents are in Alexandria? Summarize the most relevant one.",
  tools: [
    {
      type: "mcp",
      server_label: "alexandria",
      server_description: "Read-only Alexandria document index.",
      server_url: publicMcpUrl,
      ...(mcpApiKey ? { headers: { Authorization: `Bearer ${mcpApiKey}` } } : {}),
      require_approval: "never",
    },
  ],
});

console.log(response.output_text);
```

#### Python

```python
import asyncio
import os

from openai import AsyncOpenAI
from openai.types.responses.tool_param import Mcp

SYSTEM_PROMPT = (
    "You answer questions using the Alexandria document index. "
    "Start with list_collections, then get_collection and find_in_collection to locate material."
)


async def main() -> None:
    public_mcp_url = os.environ["ALEXANDRIA_PUBLIC_MCP_URL"]
    mcp_api_key = os.getenv("MCP_API_KEY")
    mcp_tool: Mcp = {
        "type": "mcp",
        "server_label": "alexandria",
        "server_description": "Read-only Alexandria document index.",
        "server_url": public_mcp_url,
        "require_approval": "never",
    }
    if mcp_api_key:
        mcp_tool["headers"] = {"Authorization": f"Bearer {mcp_api_key}"}

    async with AsyncOpenAI() as openai:
        response = await openai.responses.create(
            model=os.getenv("OPENAI_MODEL", "gpt-6.3-astra"),
            instructions=SYSTEM_PROMPT,
            input=os.getenv("QUESTION")
            or "Which documents are in Alexandria? Summarize the most relevant one.",
            tools=[mcp_tool],
        )
        print(response.output_text)


if __name__ == "__main__":
    asyncio.run(main())
```

#### Go

```go
package main

import (
	"context"
	"fmt"
	"log"
	"os"

	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/responses"
)

const systemPrompt = "You answer questions using the Alexandria document index. " +
	"Start with list_collections, then get_collection and find_in_collection to locate material."

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func main() {
	publicURL := os.Getenv("ALEXANDRIA_PUBLIC_MCP_URL")
	if publicURL == "" {
		log.Fatal("Set ALEXANDRIA_PUBLIC_MCP_URL to a public https:// MCP URL")
	}

	mcpTool := responses.ToolParamOfMcp("alexandria")
	mcpTool.OfMcp.ServerURL = openai.String(publicURL)
	mcpTool.OfMcp.ServerDescription = openai.String("Read-only Alexandria document index.")
	mcpTool.OfMcp.RequireApproval = responses.ToolMcpRequireApprovalUnionParam{
		OfMcpToolApprovalSetting: openai.String("never"),
	}
	if key := os.Getenv("MCP_API_KEY"); key != "" {
		mcpTool.OfMcp.Headers = map[string]string{"Authorization": "Bearer " + key}
	}

	client := openai.NewClient()
	response, err := client.Responses.New(context.Background(), responses.ResponseNewParams{
		Model:        envOr("OPENAI_MODEL", "gpt-6.3-astra"),
		Instructions: openai.String(systemPrompt),
		Input: responses.ResponseNewParamsInputUnion{
			OfString: openai.String(envOr("QUESTION", "Which documents are in Alexandria? Summarize the most relevant one.")),
		},
		Tools: []responses.ToolUnionParam{mcpTool},
	})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(response.OutputText())
}
```

When the remote connector calls Alexandria, the MCP server is contacted from OpenAI's network:

- Bind it to the public interface (`MCP_HOST=0.0.0.0`) behind a TLS-terminating proxy, and set `MCP_ALLOWED_HOSTS` (and `MCP_ALLOWED_ORIGINS` if needed) to the hostname OpenAI will use. Otherwise the localhost Host/Origin checks return `403`.
- Enable `--auth-enabled` / `MCP_AUTH_ENABLED=true` with a strong key. The optional header above is sent as a static Bearer token; Alexandria does not accept OAuth flows.

## Use the tools

The MCP tools are the same seven read-only tools used elsewhere in Alexandria:

| Tool | Input | Purpose |
| ---- | ----- | ------- |
| `list_collections` | none | List collections and document counts. Start here. |
| `get_collection` | `collection_id` | Get a collection's compact document cards (`id`, `name`, `summary`, `keywords`, `language`). |
| `get_document_outline` | `doc_id`, optional `node_id`, optional `depth`, optional `max_nodes` | Get a bounded outline subtree. `truncated`/`total` report missing nodes. |
| `read_section` | `doc_id`, `node_id`, optional `max_chars` | Read a section's Markdown text slice plus direct children metadata. |
| `find_documents` | `collection_id`, `query`, optional `limit` | Language-aware full-text search over document cards. |
| `find_in_collection` | `collection_id`, `query`, optional `limit` | Language-aware full-text search over all sections in a collection. |
| `find_in_document` | `doc_id`, `query`, optional `limit` | Language-aware full-text search over sections of one document. |

Recommended navigation flow: `list_collections` → `get_collection` → `find_in_collection` → `read_section`, or `get_document_outline(doc_id, depth=2)` → `read_section`.

## Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| `ECONNREFUSED` connecting to `127.0.0.1:3002` | MCP server is not running. Start `bun run start-mcp`. |
| `401` from the remote connector | The public URL or key is wrong; check `ALEXANDRIA_PUBLIC_MCP_URL` and `MCP_API_KEY`. |
| `403` from the remote connector | Configure `MCP_ALLOWED_HOSTS`/`MCP_ALLOWED_ORIGINS` for the public hostname. Do not use localhost allowlists for remote URLs. |
| Model answers without calling tools | The model does not support tool calling, or the system prompt did not make the request clear. |
| Only one tool call happens | The client-side loop is not bounded; in local bridges pass `step < 10` as in the examples. |
| `module not found` / schema errors in TypeScript | Use Bun with `@modelcontextprotocol/client` v2 (`new Client` + `StreamableHTTPClientTransport`); old `@modelcontextprotocol/sdk` examples use different APIs. |

## References

- [OpenAI Responses API](https://developers.openai.com/api/docs/guides/responses/overview)
- [MCP with the Responses API](https://developers.openai.com/api/docs/guides/tools-connectors-mcp)
- [OpenAI MCP server connection (local)](https://developers.openai.com/api/docs/guides/tools-connectors-mcp#connect-to-a-local-mcp-server-with-a-secure-mcp-tunnel)
- [OpenAI SDK reference](https://developers.openai.com/api/reference/overview)
- [Alexandria MCP server](../src/mcp/README.md)
