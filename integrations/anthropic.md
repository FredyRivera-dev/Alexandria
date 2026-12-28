# Anthropic

The official [Anthropic SDK](https://docs.anthropic.com/en/api/references) can connect to Alexandria's read-only MCP server in two ways:

1. **Local client-side MCP bridge** — the app discovers tools with the MCP client and runs them through Anthropic's beta tool runner. This works with a local Alexandria server.
2. **Remote MCP connector** — the model calls Anthropic's hosted MCP connector with a public `https://` server URL. This requires a deployed HTTPS endpoint and is not suitable for `127.0.0.1` or stdio.

Both modes expose the same seven read-only tools.

## Prerequisites

1. The Alexandria MCP server is running (default `http://127.0.0.1:3002/mcp`):

   ```sh
   bun run db:up
   bun run start-mcp
   ```

2. Verify the endpoint responds (add `-H "Authorization: Bearer $MCP_API_KEY"` when `--auth-enabled` is used):

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' \
     -X POST http://127.0.0.1:3002/mcp \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

3. Install the Anthropic SDK and, for the local bridge, the MCP client and MCP helpers:

   ```sh
   # TypeScript / Bun
   bun add @anthropic-ai/sdk @modelcontextprotocol/client

   # Python 3.11+
   pip install 'anthropic[mcp]' mcp httpx2

   # Go
   go get github.com/anthropics/anthropic-sdk-go/v2@latest github.com/modelcontextprotocol/go-sdk@latest
   ```

   Set `ANTHROPIC_API_KEY`. The examples default to `claude-opus-5-6`; set `ANTHROPIC_MODEL` to override.

## Local client-side MCP bridge

The recommended setup for local Alexandria. The app lists MCP tools, converts them to Anthropic beta tools, and lets the beta tool runner execute the calls.

### TypeScript

Save as `anthropic-local.ts` and run with `bun run anthropic-local.ts`:

```ts
import Anthropic from "@anthropic-ai/sdk";
import {
  mcpTools,
  type MCPCallToolResultLike,
  type MCPClientLike,
} from "@anthropic-ai/sdk/helpers/beta/mcp";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const SYSTEM_PROMPT =
  "You answer questions using the Alexandria document index. " +
  "Start with list_collections, then get_collection and find_in_collection to locate material. " +
  "Use get_document_outline and read_section to read. " +
  "Use find_documents and find_in_document for narrower searches. " +
  "Cite document names and section titles.";

const mcpApiKey = process.env.MCP_API_KEY;
const mcp = new Client({ name: "alexandria-anthropic-example", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL(process.env.ALEXANDRIA_MCP_URL ?? "http://127.0.0.1:3002/mcp"),
  mcpApiKey
    ? { requestInit: { headers: { Authorization: `Bearer ${mcpApiKey}` } } }
    : undefined,
);

await mcp.connect(transport);
try {
  const { tools } = await mcp.listTools();
  const mcpClient: MCPClientLike = {
    callTool: (params) =>
      mcp.callTool(params) as Promise<MCPCallToolResultLike>,
  };

  const anthropic = new Anthropic();
  const finalMessage = await anthropic.beta.messages.toolRunner({
    model: process.env.ANTHROPIC_MODEL ?? "claude-opus-5-6",
    max_tokens: 2048,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content:
          process.env.QUESTION ??
          "Which documents are in Alexandria? Summarize the most relevant one.",
      },
    ],
    tools: mcpTools(tools, mcpClient),
  });

  for (const block of finalMessage.content) {
    if (block.type === "text") console.log(block.text);
  }
} finally {
  await mcp.close();
}
```

### Python

Save as `anthropic_local.py` and run with `python anthropic_local.py`:

```python
import asyncio
import os

import httpx2
from anthropic import AsyncAnthropic
from anthropic.lib.tools.mcp import async_mcp_tool
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

SYSTEM_PROMPT = (
    "You answer questions using the Alexandria document index. "
    "Start with list_collections, then get_collection and find_in_collection to locate material. "
    "Use get_document_outline and read_section to read. "
    "Use find_documents and find_in_document for narrower searches. "
    "Cite document names and section titles."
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

                async with AsyncAnthropic() as anthropic:
                    runner = anthropic.beta.messages.tool_runner(
                        model=os.getenv("ANTHROPIC_MODEL", "claude-opus-5-6"),
                        max_tokens=2048,
                        system=SYSTEM_PROMPT,
                        messages=[
                            {
                                "role": "user",
                                "content": os.getenv("QUESTION")
                                or "Which documents are in Alexandria? Summarize the most relevant one.",
                            }
                        ],
                        tools=[
                            async_mcp_tool(tool, mcp_client)
                            for tool in tools_result.tools
                        ],
                    )
                    final_message = await runner.until_done()
                    for block in final_message.content:
                        if block.type == "text":
                            print(block.text)


if __name__ == "__main__":
    asyncio.run(main())
```

### Go

Save as `anthropic_local.go` and run with `go run anthropic_local.go`:

```go
package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"

	"github.com/anthropics/anthropic-sdk-go/v2"
	anthropicmcp "github.com/anthropics/anthropic-sdk-go/v2/mcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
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

func main() {
	ctx := context.Background()
	mcpClient := mcp.NewClient(&mcp.Implementation{Name: "alexandria-anthropic-example", Version: "1.0.0"}, nil)
	session, err := mcpClient.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   envOr("ALEXANDRIA_MCP_URL", "http://127.0.0.1:3002/mcp"),
		HTTPClient: mcpHTTPClient(),
	}, nil)
	must(err)
	defer session.Close()

	toolsResult, err := session.ListTools(ctx, nil)
	must(err)
	betaTools, err := anthropicmcp.NewBetaTools(toolsResult.Tools, session)
	must(err)

	client := anthropic.NewClient()
	model := anthropic.Model(envOr("ANTHROPIC_MODEL", string(anthropic.ModelClaudeOpus5_6)))
	runner := client.Beta.Messages.NewToolRunner(betaTools, anthropic.BetaToolRunnerParams{
		BetaMessageNewParams: anthropic.BetaMessageNewParams{
			Model:     model,
			MaxTokens: 2048,
			System:    []anthropic.BetaTextBlockParam{{Text: systemPrompt}},
			Messages: []anthropic.BetaMessageParam{
				anthropic.NewBetaUserMessage(anthropic.NewBetaTextBlock(
					envOr("QUESTION", "Which documents are in Alexandria? Summarize the most relevant one."),
				)),
			},
		},
	})
	finalMessage, err := runner.RunToCompletion(ctx)
	must(err)
	for _, block := range finalMessage.Content {
		if block.Type == "text" {
			fmt.Println(block.Text)
		}
	}
}
```

Key points:

- The beta tool runner executes tool calls automatically and returns the final assistant message. Do not pass `beta` headers manually for this helper; the tool runner handles it.
- The MCP client sends `Authorization: Bearer <key>` only when `MCP_API_KEY` is set. Alexandria does not accept OAuth; do not configure OAuth flows for the MCP endpoint.
- MCP calls are local and read-only: the seven tools stay unchanged.

### Remote MCP connector

When the model should call Alexandria through Anthropic's hosted connector, you must use a public `https://` MCP URL. Anthropic does not support `http://127.0.0.1` or stdio servers.

#### TypeScript

```ts
import Anthropic from "@anthropic-ai/sdk";

const SYSTEM_PROMPT =
  "You answer questions using the Alexandria document index. " +
  "Start with list_collections, then get_collection and find_in_collection to locate material.";

const anthropic = new Anthropic();
const mcpApiKey = process.env.MCP_API_KEY;
const publicMcpUrl = process.env.ALEXANDRIA_PUBLIC_MCP_URL;
if (!publicMcpUrl) throw new Error("Set ALEXANDRIA_PUBLIC_MCP_URL to a public https:// MCP URL");

const message = await anthropic.beta.messages.create({
  model: process.env.ANTHROPIC_MODEL ?? "claude-opus-5-6",
  max_tokens: 2048,
  system: SYSTEM_PROMPT,
  messages: [
    {
      role: "user",
      content:
        process.env.QUESTION ??
        "Which documents are in Alexandria? Summarize the most relevant one.",
    },
  ],
  mcp_servers: [
    {
      type: "url",
      url: publicMcpUrl,
      name: "alexandria",
      ...(mcpApiKey ? { authorization_token: mcpApiKey } : {}),
    },
  ],
  tools: [{ type: "mcp_toolset", mcp_server_name: "alexandria" }],
  betas: ["mcp-client-2026-11-21"],
});

for (const block of message.content) {
  if (block.type === "text") console.log(block.text);
}
```

#### Python

```python
import asyncio
import os

from anthropic import AsyncAnthropic

SYSTEM_PROMPT = (
    "You answer questions using the Alexandria document index. "
    "Start with list_collections, then get_collection and find_in_collection to locate material."
)


async def main() -> None:
    public_mcp_url = os.environ["ALEXANDRIA_PUBLIC_MCP_URL"]
    mcp_server: dict[str, object] = {
        "type": "url",
        "url": public_mcp_url,
        "name": "alexandria",
    }
    if mcp_api_key := os.getenv("MCP_API_KEY"):
        mcp_server["authorization_token"] = mcp_api_key

    async with AsyncAnthropic() as anthropic:
        message = await anthropic.beta.messages.create(
            model=os.getenv("ANTHROPIC_MODEL", "claude-opus-5-6"),
            max_tokens=2048,
            system=SYSTEM_PROMPT,
            messages=[
                {
                    "role": "user",
                    "content": os.getenv("QUESTION")
                    or "Which documents are in Alexandria? Summarize the most relevant one.",
                }
            ],
            mcp_servers=[mcp_server],  # type: ignore[list-item]
            tools=[{"type": "mcp_toolset", "mcp_server_name": "alexandria"}],
            betas=["mcp-client-2026-11-21"],
        )
        for block in message.content:
            if block.type == "text":
                print(block.text)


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

	"github.com/anthropics/anthropic-sdk-go/v2"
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

	server := anthropic.BetaRequestMCPServerURLDefinitionParam{
		Name: "alexandria",
		URL:  publicURL,
	}
	if key := os.Getenv("MCP_API_KEY"); key != "" {
		server.AuthorizationToken = anthropic.String(key)
	}

	client := anthropic.NewClient()
	model := anthropic.Model(envOr("ANTHROPIC_MODEL", string(anthropic.ModelClaudeOpus5_6)))
	message, err := client.Beta.Messages.New(context.Background(), anthropic.BetaMessageNewParams{
		Model:     model,
		MaxTokens: 2048,
		System:    []anthropic.BetaTextBlockParam{{Text: systemPrompt}},
		Messages: []anthropic.BetaMessageParam{
			anthropic.NewBetaUserMessage(anthropic.NewBetaTextBlock(
				envOr("QUESTION", "Which documents are in Alexandria? Summarize the most relevant one."),
			)),
		},
		MCPServers: []anthropic.BetaRequestMCPServerURLDefinitionParam{server},
		Tools: []anthropic.BetaToolUnionParam{
			anthropic.BetaToolUnionParamOfMCPToolset("alexandria"),
		},
		Betas: []anthropic.AnthropicBeta{anthropic.AnthropicBetaMCPClient2026_11_21},
	})
	if err != nil {
		log.Fatal(err)
	}
	for _, block := range message.Content {
		if block.Type == "text" {
			fmt.Println(block.Text)
		}
	}
}
```

Important connector details:

- Send only one `mcp-client` beta header (`mcp-client-2026-11-21` here). Older headers are still accepted but do not stack them.
- `authorization_token` is sent as an OAuth Bearer token to the MCP endpoint. Alexandria uses a static key, so set the same `MCP_API_KEY`; do not try to pass arbitrary custom headers — the connector cannot.
- The connector sends its requests from Anthropic's network. If you enable `--auth-enabled`, enable it on a public HTTPS endpoint behind TLS and set host/origin allowlists (`MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`) to match the hostname the connector uses.
- The connector only performs tool calls; it does not read resources or prompts, and does not work with stdio servers.

## Use the tools

The same seven read-only tools are exposed. Recommended navigation flow: `list_collections` → `get_collection` → `find_in_collection` → `read_section`, or `get_document_outline` → `read_section`. Search hits include `snippet` (with `**` matches) and an ancestor `path`; document cards include the detected `language`; outlines are bounded by `depth`/`max_nodes`.

## Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| `ECONNREFUSED` connecting to `127.0.0.1:3002` | MCP server is not running. Start `bun run start-mcp`. |
| `401` from the connector | The public URL or `authorization_token` is wrong; check `ALEXANDRIA_PUBLIC_MCP_URL` and `MCP_API_KEY`. |
| `403` from the connector | Host/Origin validation is rejecting the connector's requests. Configure `MCP_ALLOWED_HOSTS`/`MCP_ALLOWED_ORIGINS` for the public hostname. |
| Connector cannot use the server | The connector only supports public HTTPS MCP servers, not `127.0.0.1` or stdio. Use the local bridge or deploy the server. |
| No tool calls happen | The beta helper or toolset name is wrong, or the beta header is missing. Use exactly one `mcp-client-2026-11-21` beta header. |
| Model answers too briefly | Lower the tool loop limit is not enough; the tool runner executes tools automatically and returns the final message. If the model ignores tools, make the system prompt more explicit. |

## References

- [Anthropic MCP connector](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/mcp-connector)
- [Client-side MCP tools](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/client-side-mcp)
- [Anthropic beta arguments](https://docs.anthropic.com/en/docs/build-with-claude/beta-headers)
- [Alexandria MCP server](../src/mcp/README.md)
