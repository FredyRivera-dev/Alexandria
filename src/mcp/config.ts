import { localhostAllowedHostnames, localhostAllowedOrigins } from "@modelcontextprotocol/server";
import type { McpConfig } from "@/types/mcp";
import { loadApiKeyAuth } from "@/utils/auth";
import { parseInteger, parseList } from "@/utils/env";

export const DEFAULT_MCP_PORT = 3002;
export const DEFAULT_MCP_HOST = "127.0.0.1";

export function loadMcpConfig(env: Record<string, string | undefined> = process.env): McpConfig {
    const databaseUrl = env.READER_DATABASE_URL?.trim();
    if (!databaseUrl) {
        throw new Error("READER_DATABASE_URL is required: the MCP server connects with the read-only Postgres role");
    }

    return {
        databaseUrl,
        port: parseInteger(env.MCP_PORT, DEFAULT_MCP_PORT, "MCP_PORT", { min: 1, max: 65535 }),
        hostname: env.MCP_HOST?.trim() || DEFAULT_MCP_HOST,
        allowedHosts: parseList(env.MCP_ALLOWED_HOSTS) ?? localhostAllowedHostnames(),
        allowedOrigins: parseList(env.MCP_ALLOWED_ORIGINS) ?? localhostAllowedOrigins(),
        auth: loadApiKeyAuth(env, {
            enabledVar: "MCP_AUTH_ENABLED",
            apiKeyVar: "MCP_API_KEY",
        }),
    };
}
