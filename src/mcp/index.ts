import {
    OAuthError,
    OAuthErrorCode,
    bearerAuthChallengeResponse,
    createMcpHandler,
    hostHeaderValidationResponse,
    originValidationResponse,
} from "@modelcontextprotocol/server";
import type { SQL } from "bun";
import { createDb } from "../db/client";
import type { ApiKeyAuthConfig } from "@/types/auth";
import type { McpConfig, McpRequestHandler, RunningMcp } from "@/types/mcp";
import { isAuthorizedApiKey } from "@/utils/auth";
import { messageOf } from "@/utils/errors";
import { loadMcpConfig } from "./config";
import { createMcpServer } from "./server";

type McpHandlerConfig = Pick<McpConfig, "allowedHosts" | "allowedOrigins"> & {
    auth?: ApiKeyAuthConfig;
};

/** Standard MCP/OAuth-style 401 challenge for a missing or invalid static API key. */
function unauthorizedResponse(): Response {
    return bearerAuthChallengeResponse(
        new OAuthError(OAuthErrorCode.InvalidToken, "Missing or invalid API key"),
    );
}

/**
 * Builds the guarded Streamable HTTP handler for the MCP server.
 * Host and Origin validation run before authentication and the MCP handler (DNS rebinding protection).
 */
export function createMcpRequestHandler(db: SQL, config: McpHandlerConfig): McpRequestHandler {
    const handler = createMcpHandler(() => createMcpServer(db), {
        onerror: (error) => console.error(`[mcp] ${messageOf(error)}`),
    });
    const apiKey = config.auth?.enabled ? config.auth.apiKey : null;

    return {
        fetch: async (request: Request) => {
            const rejected =
                hostHeaderValidationResponse(request, config.allowedHosts) ??
                originValidationResponse(request, config.allowedOrigins);
            if (rejected) {
                return rejected;
            }
            if (apiKey !== null && !isAuthorizedApiKey(request, apiKey)) {
                return unauthorizedResponse();
            }
            return handler.fetch(request);
        },
        close: () => handler.close(),
    };
}

/**
 * Starts the standalone MCP server in the current process.
 * It is independent from the indexer HTTP API and uses the read-only database role.
 */
export async function startMcpServer(config: McpConfig): Promise<RunningMcp> {
    const db = createDb(config.databaseUrl);
    let handler: McpRequestHandler | null = null;
    let server: ReturnType<typeof Bun.serve> | null = null;

    try {
        await db`select 1`;
        handler = createMcpRequestHandler(db, config);
        server = Bun.serve({
            hostname: config.hostname,
            port: config.port,
            fetch: handler.fetch,
        });
    } catch (error) {
        await handler?.close().catch(() => {});
        await db.close().catch(() => {});
        throw error;
    }

    if (!server || !handler) {
        await db.close().catch(() => {});
        throw new Error("Failed to start MCP server");
    }

    const runningHandler = handler;
    const runningServer = server;
    let stopped = false;
    const stop = async () => {
        if (stopped) {
            return;
        }
        stopped = true;
        runningServer.stop(true);
        await runningHandler.close().catch(() => {});
        await db.close().catch(() => {});
    };

    return { config, server: runningServer, stop };
}

// Re-exported so callers (and tests) can mount the server with their own database client.
export { createMcpServer } from "./server";

if (import.meta.main) {
    const config = loadMcpConfig();
    const running = await startMcpServer(config);

    console.log(`[mcp] listening on http://${config.hostname}:${running.server.port}/mcp`);
    console.log("[mcp] using read-only database connection");
    console.log(`[mcp] API auth: ${config.auth.enabled ? "enabled" : "disabled"}`);

    const shutdown = async () => {
        await running.stop();
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}
