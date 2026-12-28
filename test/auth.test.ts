import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { indexerEnvFromFlags, mcpEnvFromFlags, parseIndexerUpArgs, parseMcpUpArgs } from "../src/index";
import { loadIndexerConfig } from "../src/indexer/config";
import { createApp } from "../src/indexer/index";
import { loadMcpConfig } from "../src/mcp/config";
import { createMcpRequestHandler } from "../src/mcp/index";

const INDEXER_ENV = {
    DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5432/alexandria",
    LLM_CLIENT: "OpenAICompatible",
    LLM_MODEL: "test-model",
    LLM_BASE_URL: "http://127.0.0.1:11434/v1",
    LLM_API_KEY: "dummy",
};

const MCP_ENV = {
    READER_DATABASE_URL: "postgres://alexandria_reader:change-me@127.0.0.1:5432/alexandria",
};

// Routes exercised in these unit tests either reject before touching the database or read a list.
const fakeDb = (async () => []) as unknown as SQL;

describe("API-key auth configuration", () => {
    test("indexer auth is disabled by default and requires a key when enabled", () => {
        expect(loadIndexerConfig({ ...INDEXER_ENV }).auth).toEqual({ enabled: false, apiKey: null });
        expect(
            loadIndexerConfig({
                ...INDEXER_ENV,
                INDEXER_AUTH_ENABLED: "true",
                INDEXER_API_KEY: "  secret-key  ",
            }).auth,
        ).toEqual({ enabled: true, apiKey: "secret-key" });
        expect(() => loadIndexerConfig({ ...INDEXER_ENV, INDEXER_AUTH_ENABLED: "true" })).toThrow(
            "INDEXER_API_KEY is required",
        );
        expect(() =>
            loadIndexerConfig({ ...INDEXER_ENV, INDEXER_AUTH_ENABLED: "maybe", INDEXER_API_KEY: "secret-key" }),
        ).toThrow("INDEXER_AUTH_ENABLED must be true or false");
        expect(() =>
            loadIndexerConfig({ ...INDEXER_ENV, INDEXER_AUTH_ENABLED: "true", INDEXER_API_KEY: "has space" }),
        ).toThrow("must not contain whitespace");
    });

    test("MCP auth is disabled by default and requires a key when enabled", () => {
        expect(loadMcpConfig({ ...MCP_ENV }).auth).toEqual({ enabled: false, apiKey: null });
        expect(
            loadMcpConfig({
                ...MCP_ENV,
                MCP_AUTH_ENABLED: "1",
                MCP_API_KEY: "mcp-secret",
            }).auth,
        ).toEqual({ enabled: true, apiKey: "mcp-secret" });
        expect(() => loadMcpConfig({ ...MCP_ENV, MCP_AUTH_ENABLED: "true" })).toThrow("MCP_API_KEY is required");
        expect(() =>
            loadMcpConfig({ ...MCP_ENV, MCP_AUTH_ENABLED: "yes", MCP_API_KEY: "mcp-secret" }),
        ).toThrow("MCP_AUTH_ENABLED must be true or false");
    });

    test("CLI flags override the auth environment variables", () => {
        const indexer = parseIndexerUpArgs(["--auth-enabled", "--auth-key", "cli-key"]);
        expect(indexer).toEqual({
            ok: true,
            value: { help: false, authEnabled: true, authKey: "cli-key" },
        });
        if (indexer.ok) {
            const env = indexerEnvFromFlags(indexer.value, { INDEXER_AUTH_ENABLED: "false", INDEXER_API_KEY: "old" });
            expect(env.INDEXER_AUTH_ENABLED).toBe("true");
            expect(env.INDEXER_API_KEY).toBe("cli-key");
        }

        const mcp = parseMcpUpArgs(["--auth-enabled", "--auth-key=cli-key"]);
        expect(mcp).toEqual({
            ok: true,
            value: { help: false, authEnabled: true, authKey: "cli-key" },
        });
        if (mcp.ok) {
            const env = mcpEnvFromFlags(mcp.value, { MCP_AUTH_ENABLED: "false", MCP_API_KEY: "old" });
            expect(env.MCP_AUTH_ENABLED).toBe("true");
            expect(env.MCP_API_KEY).toBe("cli-key");
        }

        expect(parseIndexerUpArgs(["--auth-enabled=true"])).toEqual({
            ok: false,
            error: "--auth-enabled does not take a value",
        });
        expect(parseMcpUpArgs(["--auth-key"])).toEqual({
            ok: false,
            error: "--auth-key requires a value",
        });
    });
});

describe("Indexer HTTP API auth", () => {
    function app(auth?: { enabled: true; apiKey: string } | { enabled: false; apiKey: null }) {
        return createApp({
            db: fakeDb,
            docsJobDir: "/tmp/opencode",
            maxFileBytes: 1024,
            ...(auth ? { auth } : {}),
        });
    }

    test("disabled by default and accepts requests without an Authorization header", async () => {
        const response = await app().request("/collections");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ collections: [] });
    });

    test("enabled auth protects API routes but leaves GET /health public", async () => {
        const secured = app({ enabled: true, apiKey: "secret-key" });

        const health = await secured.request("/health");
        expect(health.status).toBe(200);
        expect(await health.json()).toEqual({ ok: true });

        const healthWithQuery = await secured.request("/health?probe=1");
        expect(healthWithQuery.status).toBe(200);
        expect(await healthWithQuery.json()).toEqual({ ok: true });

        const rejectedHeaders: Array<Record<string, string>> = [
            {},
            { Authorization: "Bearer wrong-key" },
            { Authorization: "Basic secret-key" },
            { Authorization: "Bearer " },
        ];
        for (const headers of rejectedHeaders) {
            const rejected = await secured.request("/collections", { headers });
            expect(rejected.status).toBe(401);
            expect(rejected.headers.get("www-authenticate")).toBe('Bearer realm="alexandria"');
            expect(await rejected.json()).toEqual({ error: "Unauthorized" });
        }

        const accepted = await secured.request("/collections", {
            headers: { Authorization: "Bearer secret-key" },
        });
        expect(accepted.status).toBe(200);
        expect(await accepted.json()).toEqual({ collections: [] });
    });
});

describe("MCP server auth", () => {
    function request(
        headers: Record<string, string> = {},
        method = "tools/list",
        params?: Record<string, unknown>,
    ): Request {
        return new Request("http://127.0.0.1:3002/mcp", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                Host: "127.0.0.1:3002",
                Origin: "http://127.0.0.1:3002",
                ...headers,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
        });
    }

    test("disabled by default and accepts MCP requests without a token", async () => {
        const handler = createMcpRequestHandler(fakeDb, {
            allowedHosts: ["127.0.0.1", "localhost"],
            allowedOrigins: ["127.0.0.1", "localhost"],
        });
        try {
            const response = await handler.fetch(request());
            expect(response.status).toBe(200);
        } finally {
            await handler.close();
        }
    });

    test("enabled auth rejects missing/invalid keys with a Bearer challenge and accepts the key", async () => {
        const handler = createMcpRequestHandler(fakeDb, {
            allowedHosts: ["127.0.0.1", "localhost"],
            allowedOrigins: ["127.0.0.1", "localhost"],
            auth: { enabled: true, apiKey: "mcp-secret" },
        });
        try {
            const rejectedHeaders: Array<Record<string, string>> = [
                {},
                { Authorization: "Bearer wrong-key" },
                { Authorization: "Basic mcp-secret" },
            ];
            for (const headers of rejectedHeaders) {
                const rejected = await handler.fetch(request(headers));
                expect(rejected.status).toBe(401);
                expect(rejected.headers.get("www-authenticate")).toContain("Bearer");
                expect(rejected.headers.get("www-authenticate")).toContain("invalid_token");
                const body = (await rejected.json()) as { error?: string };
                expect(body.error).toBe("invalid_token");
            }

            const accepted = await handler.fetch(request({ Authorization: "Bearer mcp-secret" }));
            expect(accepted.status).toBe(200);
            const contentType = accepted.headers.get("content-type") ?? "";
            const raw = await accepted.text();
            const body = contentType.includes("text/event-stream")
                ? (JSON.parse(
                      raw
                          .split("\n")
                          .filter((line) => line.startsWith("data:"))
                          .map((line) => line.slice(5).trim())
                          .find((line) => line.includes('"result"'))!,
                  ) as { result?: { tools?: unknown[] } })
                : (JSON.parse(raw) as { result?: { tools?: unknown[] } });
            expect(body.result?.tools?.length).toBe(7);

            const initRejected = await handler.fetch(
                request(
                    {},
                    "initialize",
                    {
                        protocolVersion: "2025-06-18",
                        capabilities: {},
                        clientInfo: { name: "test-client", version: "1.0.0" },
                    },
                ),
            );
            expect(initRejected.status).toBe(401);

            const initAccepted = await handler.fetch(
                request(
                    { Authorization: "Bearer mcp-secret" },
                    "initialize",
                    {
                        protocolVersion: "2025-06-18",
                        capabilities: {},
                        clientInfo: { name: "test-client", version: "1.0.0" },
                    },
                ),
            );
            expect(initAccepted.status).toBe(200);

            const badHost = await handler.fetch(request({ Host: "evil.example" }));
            expect(badHost.status).toBe(403);
            const badOrigin = await handler.fetch(request({ Origin: "http://evil.example" }));
            expect(badOrigin.status).toBe(403);
        } finally {
            await handler.close();
        }
    });
});
