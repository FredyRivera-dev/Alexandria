# OpenAI-compatible providers

Use the official [OpenAI SDK](https://developers.openai.com/api/docs/sdks/openai) with any endpoint that implements the OpenAI Chat Completions API: Ollama, vLLM, LM Studio, OpenRouter, or your own gateway.

Alexandria does not expose a remote MCP connector to third-party providers, so the recommended and only reliable approach is a **client-side MCP bridge**: the app lists the MCP tools, converts them to `function` tools, asks the model to call them, executes the calls against Alexandria itself, and feeds results back to the model.

The local endpoint defaults to `http://127.0.0.1:3002/mcp`; if the MCP server runs with `--auth-enabled` / `MCP_AUTH_ENABLED=true`, set `MCP_API_KEY` and the examples send `Authorization: Bearer <key>` on every MCP request.

## Prerequisites

1. Postgres is running with at least one indexed document and the Alexandria MCP server is running:

   ```sh
   bun run db:up
   bun run start-mcp
   ```

2. Install the OpenAI SDK and the MCP client:

   ```sh
   # TypeScript / Bun
   bun add openai @modelcontextprotocol/client

   # Python 3.11+
   pip install openai mcp httpx2

   # Go
   go get github.com/openai/openai-go/v3@latest github.com/modelcontextprotocol/go-sdk@latest
   ```

3. Point the client at an OpenAI-compatible endpoint that supports function/tool calling. For Ollama, for example:

   ```sh
   export LLM_BASE_URL=http://127.0.0.1:11434/v1   # include /v1
   export LLM_API_KEY=dummy                        # required by the SDK, ignored by most local servers
   export LLM_MODEL=your-tool-calling-model
   export ALEXANDRIA_MCP_URL=http://127.0.0.1:3002/mcp
   # Optional: only when the MCP server uses --auth-enabled
   # export MCP_API_KEY=your-mcp-api-key
   ```

## TypeScript

Save as `openai-compatible.ts` and run with `bun run openai-compatible.ts`:

```ts
import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const SYSTEM_PROMPT =
  "You answer questions using the Alexandria document index. " +
  "Start with list_collections, then get_collection and find_in_collection to locate material. " +
  "Use get_document_outline and read_section to read. " +
  "Use find_documents and find_in_document for narrower searches. " +
  "Cite document names and section titles.";

const mcpApiKey = process.env.MCP_API_KEY;
const mcp = new Client({ name: "alexandria-compatible-example", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL(process.env.ALEXANDRIA_MCP_URL ?? "http://127.0.0.1:3002/mcp"),
  mcpApiKey
    ? { requestInit: { headers: { Authorization: `Bearer ${mcpApiKey}` } } }
    : undefined,
);

await mcp.connect(transport);
try {
  const { tools: mcpTools } = await mcp.listTools();
  const tools: ChatCompletionTool[] = mcpTools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.inputSchema as Record<string, unknown>,
    },
  }));

  const llm = new OpenAI({
    apiKey: process.env.LLM_API_KEY ?? "dummy",
    baseURL: process.env.LLM_BASE_URL ?? "http://127.0.0.1:11434/v1",
  });
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content:
        process.env.QUESTION ??
        "Which documents are in Alexandria? Summarize the most relevant one.",
    },
  ];

  for (let step = 0; step < 10; step++) {
    const completion = await llm.chat.completions.create({
      model: process.env.LLM_MODEL ?? "your-tool-calling-model",
      messages,
      tools,
    });

    const message = completion.choices[0]?.message;
    if (!message) throw new Error("The model returned no choices");
    messages.push(message);

    if (!message.tool_calls?.length) {
      console.log(message.content ?? "");
      break;
    }

    for (const call of message.tool_calls) {
      if (call.type !== "function") continue;
      console.log("tool call:", call.function.name);
      const args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
      const result = await mcp.callTool({ name: call.function.name, arguments: args });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(result.structuredContent ?? result.content),
      });
    }
  }
} finally {
  await mcp.close();
}
```

## Python

Save as `openai_compatible.py` and run with `python openai_compatible.py`:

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
from openai.types.chat import ChatCompletionToolParam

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
                tools: list[ChatCompletionToolParam] = [
                    {
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description or "",
                            "parameters": tool.input_schema,
                        },
                    }
                    for tool in tools_result.tools
                ]

                async with AsyncOpenAI(
                    api_key=os.getenv("LLM_API_KEY", "dummy"),
                    base_url=os.getenv("LLM_BASE_URL", "http://127.0.0.1:11434/v1"),
                ) as llm:
                    messages: list[Any] = [
                        {"role": "system", "content": SYSTEM_PROMPT},
                        {
                            "role": "user",
                            "content": os.getenv("QUESTION")
                            or "Which documents are in Alexandria? Summarize the most relevant one.",
                        },
                    ]

                    for _ in range(10):
                        completion = await llm.chat.completions.create(
                            model=os.getenv("LLM_MODEL", "your-tool-calling-model"),
                            messages=messages,
                            tools=tools,
                        )
                        message = completion.choices[0].message
                        messages.append(message.model_dump(exclude_none=True))

                        if not message.tool_calls:
                            print(message.content or "")
                            break

                        for call in message.tool_calls:
                            if call.type != "function":
                                continue
                            print("tool call:", call.function.name)
                            arguments = (
                                json.loads(call.function.arguments)
                                if call.function.arguments
                                else {}
                            )
                            result = await mcp_client.call_tool(
                                call.function.name, arguments
                            )
                            messages.append(
                                {
                                    "role": "tool",
                                    "tool_call_id": call.id,
                                    "content": serialize_tool_result(result),
                                }
                            )


if __name__ == "__main__":
    asyncio.run(main())
```

## Go

Save as `openai_compatible.go` and run with `go run openai_compatible.go`:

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
	"github.com/openai/openai-go/v3/option"
	"github.com/openai/openai-go/v3/shared"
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

func main() {
	ctx := context.Background()
	mcpClient := mcp.NewClient(&mcp.Implementation{Name: "alexandria-compatible-example", Version: "1.0.0"}, nil)
	session, err := mcpClient.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   envOr("ALEXANDRIA_MCP_URL", "http://127.0.0.1:3002/mcp"),
		HTTPClient: mcpHTTPClient(),
	}, nil)
	must(err)
	defer session.Close()

	toolsResult, err := session.ListTools(ctx, nil)
	must(err)
	tools := make([]openai.ChatCompletionToolUnionParam, 0, len(toolsResult.Tools))
	for _, tool := range toolsResult.Tools {
		schema, _ := tool.InputSchema.(map[string]any)
		if schema == nil {
			schema = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		tools = append(tools, openai.ChatCompletionFunctionTool(shared.FunctionDefinitionParam{
			Name:        tool.Name,
			Description: openai.String(tool.Description),
			Parameters:  shared.FunctionParameters(schema),
			Strict:      openai.Bool(false),
		}))
	}

	llm := openai.NewClient(
		option.WithAPIKey(envOr("LLM_API_KEY", "dummy")),
		option.WithBaseURL(envOr("LLM_BASE_URL", "http://127.0.0.1:11434/v1")),
	)
	messages := []openai.ChatCompletionMessageParamUnion{
		openai.SystemMessage(systemPrompt),
		openai.UserMessage(envOr("QUESTION", "Which documents are in Alexandria? Summarize the most relevant one.")),
	}
	model := envOr("LLM_MODEL", "your-tool-calling-model")

	for step := 0; step < 10; step++ {
		completion, err := llm.Chat.Completions.New(ctx, openai.ChatCompletionNewParams{
			Model:    shared.ChatModel(model),
			Messages: messages,
			Tools:    tools,
		})
		must(err)
		if len(completion.Choices) == 0 {
			log.Fatal("the model returned no choices")
		}

		message := completion.Choices[0].Message
		messages = append(messages, message.ToParam())
		if len(message.ToolCalls) == 0 {
			fmt.Println(message.Content)
			break
		}

		for _, toolCall := range message.ToolCalls {
			if toolCall.Type != "function" {
				continue
			}
			call := toolCall.AsFunction()
			fmt.Println("tool call:", call.Function.Name)
			args := map[string]any{}
			if call.Function.Arguments != "" {
				must(json.Unmarshal([]byte(call.Function.Arguments), &args))
			}
			result, err := session.CallTool(ctx, &mcp.CallToolParams{
				Name:      call.Function.Name,
				Arguments: args,
			})
			must(err)
			messages = append(messages, openai.ToolMessage(serializeToolResult(result), call.ID))
		}
	}
}
```

## Key points

- `baseURL`/`base_url` must include `/v1`; keep it pointed at the same host as the model server.
- Only tool-calling models work. Popular local choices: Ollama/vLLM tool-calling models, LM Studio, OpenRouter, or hosted OpenAI-compatible gateways.
- `MCP_API_KEY` is set only when Alexandria runs with `--auth-enabled`; the MCP client attaches it as a static `Authorization: Bearer` header. Do not add it to the LLM client; that is a different credential.
- The loop is capped at 10 turns. If the model returns no tool calls and no text, check that the model actually supports function calling.
- Responses are compact by design: document cards include `language`, search hits include short `snippet`s and `path`, and outlines are bounded by `depth`/`max_nodes`. `serialize_tool_result` prefers `structuredContent`/`structured_content` and falls back to text content.

## Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| `ECONNREFUSED` connecting to the LLM endpoint | The endpoint is not running or the URL is wrong. For Ollama: `ollama serve` and check `LLM_BASE_URL`. |
| `401` from Alexandria | The MCP server runs with `--auth-enabled`; set `MCP_API_KEY` to the same key. |
| `Module not found` in Python | Install `mcp`, `openai` and `httpx2`; Python examples also use `anthropic` only through `anthropic[mcp]` if you follow the Anthropic guide. |
| Model answers without tools | The model does not support function calling. Use a tool-calling model and make the system prompt explicit. |
| Loop never exits | The model keeps calling tools; the examples cap the loop at 10 turns. Stop by printing the final answer or adding an explicit stop condition. |
| Wrong tool result format | Use structured output (`structuredContent`/`structured_content`) when available; do not rely on the text rendering. |

## References

- [OpenAI SDK: custom base URL](https://developers.openai.com/api/docs/guides/base-url)
- [OpenAI-compatible providers](https://ai-sdk.dev/providers/openai-compatible-providers)
- [Alexandria MCP server](../src/mcp/README.md)
