import type { LlmConfig } from "../../src/types/ai";

export type MockChatRequest = {
    model?: string;
    messages?: Array<{ role?: string; content?: unknown }>;
    response_format?: unknown;
};

export type MockLlmReply =
    | string
    | {
          status: number;
          body?: unknown;
      };

export type MockLlmContext = {
    system: string;
    user: string;
    body: MockChatRequest;
};

function messageText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                const item = part as { text?: unknown; content?: unknown };
                return typeof item.text === "string" ? item.text : typeof item.content === "string" ? item.content : "";
            })
            .join("\n");
    }
    return "";
}

/**
 * Starts a local OpenAI-compatible chat completions endpoint for tests.
 * The responder returns either the assistant message content or an HTTP error.
 */
export function startMockLlm(
    responder: (context: MockLlmContext) => MockLlmReply | Promise<MockLlmReply>,
) {
    const requests: MockChatRequest[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            const body = (await request.json()) as MockChatRequest;
            requests.push(body);
            const system = messageText(body.messages?.find((m) => m.role === "system")?.content);
            const user = messageText(body.messages?.find((m) => m.role === "user")?.content);
            const reply = await responder({ system, user, body });
            if (typeof reply !== "string") {
                return Response.json(
                    reply.body ?? { error: { message: "mock LLM error", type: "invalid_request_error" } },
                    { status: reply.status },
                );
            }
            return Response.json({
                id: "chatcmpl-test",
                object: "chat.completion",
                created: 1,
                model: body.model ?? "mock",
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: reply },
                        finish_reason: "stop",
                    },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            });
        },
    });

    const llm: LlmConfig = {
        client: "OpenAICompatible",
        model: "mock-model",
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "test-key",
        structuredOutputs: true,
    };

    return {
        llm,
        requests,
        stop: () => server.stop(true),
    };
}

export function parsePromptJsonArray<T>(user: string, marker: string): T[] {
    const index = user.indexOf(marker);
    if (index === -1) {
        throw new Error(`Marker not found in prompt: ${marker}`);
    }
    return JSON.parse(user.slice(index + marker.length).trim()) as T[];
}

export function parseHeadingOutline(
    user: string,
): Array<{ nodeId: string; currentLevel: number; title: string }> {
    const marker = "Heading outline (tab-separated: nodeId, currentLevel, title):\n";
    const index = user.indexOf(marker);
    if (index === -1) {
        throw new Error(`Marker not found in prompt: ${marker}`);
    }
    return user
        .slice(index + marker.length)
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => {
            const [nodeId = "", currentLevel = "", ...title] = line.split("\t");
            return { nodeId, currentLevel: Number(currentLevel), title: title.join("\t") };
        });
}
