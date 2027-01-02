#!/usr/bin/env bun
import { intro, log, outro } from "@clack/prompts";
import type { IndexerUpFlags, McpUpFlags, ParseResult } from "@/types/cli";
import { messageOf } from "@/utils/errors";
import { loadIndexerConfig } from "./indexer/config";
import { startIndexer } from "./indexer/index";
import { loadMcpConfig } from "./mcp/config";
import { startMcpServer } from "./mcp/index";

const ROOT_HELP = `Alexandria — document indexing and MCP CLI

Usage:
  alexandria <command> [options]

Commands:
  indexer up [options]   Start the indexer HTTP API and worker
  mcp up [options]       Start the standalone MCP server (read-only)

Options:
  -h, --help             Show help

Run "alexandria indexer up --help" or "alexandria mcp up --help" for command options.`;

const INDEXER_HELP = `Manage the Alexandria indexer

Usage:
  alexandria indexer <command> [options]

Commands:
  up [options]   Start the indexer HTTP API and worker

Run "alexandria indexer up --help" for command options.`;

const INDEXER_UP_HELP = `Usage:
  alexandria indexer up [options]

Starts the HTTP API and the indexing worker in this process. Flags override
environment variables (and .env); any option not passed as a flag falls back to
the existing configuration.

Options:
  --database-url <url>  Postgres owner connection string (default: DATABASE_URL)
  --model <id>          LLM model for document cards (incl. detected language),
                        outline review and node summaries (required; default: LLM_MODEL)
  --client <name>       LLM client: OpenAI | OpenAICompatible | Anthropic | Google | Meta
                        (default: LLM_CLIENT or OpenAICompatible)
  --base-url <url>      LLM API base URL (required for OpenAICompatible; default: LLM_BASE_URL)
  --api-key <key>       LLM API key (default: LLM_API_KEY)
  --port <port>         HTTP port (default: INDEXER_PORT or 3001)
  --concurrency <n>     Concurrent document jobs processed by the worker
                        (1-8; default: INDEXER_CONCURRENCY or 3)
  --auth-enabled        Require Authorization: Bearer <key> on API routes
                        except GET /health (default: INDEXER_AUTH_ENABLED or false)
  --auth-key <key>      Incoming API key for auth (default: INDEXER_API_KEY)
  -h, --help            Show this help

Examples:
  alexandria indexer up --database-url postgres://postgres:postgres@127.0.0.1:5432/alexandria --client OpenAI --model gpt-4o-mini
  alexandria indexer up --model llama3.2 --base-url http://127.0.0.1:11434/v1 --api-key dummy
  alexandria indexer up --auth-enabled --auth-key "$INDEXER_API_KEY"

The remaining settings (OCR, file limits, node size, docsJob dir, ...) come from
environment variables. See src/indexer/README.md for the full list.`;

const MCP_HELP = `Manage the Alexandria MCP server

Usage:
  alexandria mcp <command> [options]

Commands:
  up [options]   Start the standalone MCP server (Streamable HTTP)

Run "alexandria mcp up --help" for command options.`;

const MCP_UP_HELP = `Usage:
  alexandria mcp up [options]

Starts the standalone MCP server (Streamable HTTP) using the read-only Postgres
role. It is independent from the indexer HTTP API and does not require the
indexer to be running. Flags override environment variables (and .env); any
option not passed as a flag falls back to the existing configuration.

Options:
  --reader-database-url <url>  Postgres read-only connection string (default: READER_DATABASE_URL)
  --port <port>                HTTP port (default: MCP_PORT or 3002)
  --host <host>                Bind address (default: MCP_HOST or 127.0.0.1)
  --auth-enabled               Require Authorization: Bearer <key> on /mcp
                               (default: MCP_AUTH_ENABLED or false)
  --auth-key <key>             Incoming API key for auth (default: MCP_API_KEY)
  -h, --help                   Show this help

Host and Origin headers are validated against localhost by default. When binding
to another interface, set MCP_ALLOWED_HOSTS (and MCP_ALLOWED_ORIGINS if needed).

Examples:
  alexandria mcp up
  alexandria mcp up --reader-database-url postgres://alexandria_reader:change-me@127.0.0.1:5432/alexandria --port 3002
  alexandria mcp up --auth-enabled --auth-key "$MCP_API_KEY"

See src/mcp/README.md for the tools and full configuration.`;

const INDEXER_VALUE_FLAGS = new Set([
    "--database-url",
    "--model",
    "--client",
    "--base-url",
    "--api-key",
    "--port",
    "--concurrency",
    "--auth-key",
]);
const MCP_VALUE_FLAGS = new Set(["--reader-database-url", "--port", "--host", "--auth-key"]);
const AUTH_ENABLED_FLAG = "--auth-enabled";

export function parseIndexerUpArgs(args: string[]): ParseResult<IndexerUpFlags> {
    const flags: IndexerUpFlags = { help: false };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;

        if (arg === "--help" || arg === "-h") {
            flags.help = true;
            continue;
        }

        let name = arg;
        let inlineValue: string | undefined;
        if (arg.startsWith("--")) {
            const eq = arg.indexOf("=");
            if (eq !== -1) {
                name = arg.slice(0, eq);
                inlineValue = arg.slice(eq + 1);
            }
        }

        if (name === AUTH_ENABLED_FLAG) {
            if (inlineValue !== undefined) {
                return { ok: false, error: `${name} does not take a value` };
            }
            flags.authEnabled = true;
            continue;
        }

        if (!INDEXER_VALUE_FLAGS.has(name)) {
            return {
                ok: false,
                error: arg.startsWith("-") ? `Unknown option: ${arg}` : `Unexpected argument: ${arg}`,
            };
        }

        let value = inlineValue;
        if (value === undefined) {
            const next = args[i + 1];
            if (next === undefined || next.startsWith("-")) {
                return { ok: false, error: `${name} requires a value` };
            }
            value = next;
            i++;
        }
        value = value.trim();
        if (!value) {
            return { ok: false, error: `${name} requires a non-empty value` };
        }

        switch (name) {
            case "--database-url":
                flags.databaseUrl = value;
                break;
            case "--model":
                flags.model = value;
                break;
            case "--client":
                flags.client = value;
                break;
            case "--base-url":
                flags.baseUrl = value;
                break;
            case "--api-key":
                flags.apiKey = value;
                break;
            case "--port":
                flags.port = value;
                break;
            case "--concurrency":
                flags.concurrency = value;
                break;
            case "--auth-key":
                flags.authKey = value;
                break;
        }
    }

    return { ok: true, value: flags };
}

/** Builds the env overlay passed to loadIndexerConfig; flags take precedence over env. */
export function indexerEnvFromFlags(
    flags: IndexerUpFlags,
    baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
    const env = { ...baseEnv };
    if (flags.databaseUrl !== undefined) {
        env.DATABASE_URL = flags.databaseUrl;
    }
    if (flags.model !== undefined) {
        env.LLM_MODEL = flags.model;
    }
    if (flags.client !== undefined) {
        env.LLM_CLIENT = flags.client;
    }
    if (flags.baseUrl !== undefined) {
        env.LLM_BASE_URL = flags.baseUrl;
    }
    if (flags.apiKey !== undefined) {
        env.LLM_API_KEY = flags.apiKey;
    }
    if (flags.port !== undefined) {
        env.INDEXER_PORT = flags.port;
    }
    if (flags.concurrency !== undefined) {
        env.INDEXER_CONCURRENCY = flags.concurrency;
    }
    if (flags.authEnabled) {
        env.INDEXER_AUTH_ENABLED = "true";
    }
    if (flags.authKey !== undefined) {
        env.INDEXER_API_KEY = flags.authKey;
    }
    return env;
}

export function parseMcpUpArgs(args: string[]): ParseResult<McpUpFlags> {
    const flags: McpUpFlags = { help: false };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;

        if (arg === "--help" || arg === "-h") {
            flags.help = true;
            continue;
        }

        let name = arg;
        let inlineValue: string | undefined;
        if (arg.startsWith("--")) {
            const eq = arg.indexOf("=");
            if (eq !== -1) {
                name = arg.slice(0, eq);
                inlineValue = arg.slice(eq + 1);
            }
        }

        if (name === AUTH_ENABLED_FLAG) {
            if (inlineValue !== undefined) {
                return { ok: false, error: `${name} does not take a value` };
            }
            flags.authEnabled = true;
            continue;
        }

        if (!MCP_VALUE_FLAGS.has(name)) {
            return {
                ok: false,
                error: arg.startsWith("-") ? `Unknown option: ${arg}` : `Unexpected argument: ${arg}`,
            };
        }

        let value = inlineValue;
        if (value === undefined) {
            const next = args[i + 1];
            if (next === undefined || next.startsWith("-")) {
                return { ok: false, error: `${name} requires a value` };
            }
            value = next;
            i++;
        }
        value = value.trim();
        if (!value) {
            return { ok: false, error: `${name} requires a non-empty value` };
        }

        switch (name) {
            case "--reader-database-url":
                flags.readerDatabaseUrl = value;
                break;
            case "--port":
                flags.port = value;
                break;
            case "--host":
                flags.host = value;
                break;
            case "--auth-key":
                flags.authKey = value;
                break;
        }
    }

    return { ok: true, value: flags };
}

/** Builds the env overlay passed to loadMcpConfig; flags take precedence over env. */
export function mcpEnvFromFlags(
    flags: McpUpFlags,
    baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
    const env = { ...baseEnv };
    if (flags.readerDatabaseUrl !== undefined) {
        env.READER_DATABASE_URL = flags.readerDatabaseUrl;
    }
    if (flags.port !== undefined) {
        env.MCP_PORT = flags.port;
    }
    if (flags.host !== undefined) {
        env.MCP_HOST = flags.host;
    }
    if (flags.authEnabled) {
        env.MCP_AUTH_ENABLED = "true";
    }
    if (flags.authKey !== undefined) {
        env.MCP_API_KEY = flags.authKey;
    }
    return env;
}

function errorLog(message: string): void {
    log.error(message, { output: process.stderr });
}

export async function runIndexerUp(args: string[]): Promise<number> {
    const parsed = parseIndexerUpArgs(args);
    if (!parsed.ok) {
        errorLog(parsed.error);
        console.error(`\n${INDEXER_UP_HELP}`);
        return 1;
    }
    if (parsed.value.help) {
        console.log(INDEXER_UP_HELP);
        return 0;
    }

    let config: ReturnType<typeof loadIndexerConfig>;
    try {
        config = loadIndexerConfig(indexerEnvFromFlags(parsed.value));
    } catch (error) {
        errorLog(messageOf(error));
        return 1;
    }

    intro("Alexandria indexer");
    let running: Awaited<ReturnType<typeof startIndexer>>;
    try {
        running = await startIndexer(config);
    } catch (error) {
        errorLog(`Could not start indexer: ${messageOf(error)}`);
        outro("Indexer not started");
        return 1;
    }

    log.success(`HTTP API listening on http://localhost:${running.server.port}`);
    log.info(`LLM: ${config.llm.client}/${config.llm.model}`);
    log.info(`Hosted OCR: ${config.ocr ? `enabled (${config.ocr.parseMode})` : "disabled"}`);
    log.info(`API auth: ${config.auth.enabled ? "enabled" : "disabled"}`);
    log.info(`Worker concurrency: ${config.concurrency}`);
    log.info(`docsJob: ${config.docsJobDir}`);
    log.info("Press Ctrl+C to stop.");

    await new Promise<void>((resolve) => {
        let stopping = false;
        const shutdown = () => {
            if (stopping) {
                return;
            }
            stopping = true;
            log.info("Stopping indexer...");
            void running.stop().finally(() => {
                outro("Indexer stopped");
                resolve();
            });
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
    });

    return 0;
}

export async function runMcpUp(args: string[]): Promise<number> {
    const parsed = parseMcpUpArgs(args);
    if (!parsed.ok) {
        errorLog(parsed.error);
        console.error(`\n${MCP_UP_HELP}`);
        return 1;
    }
    if (parsed.value.help) {
        console.log(MCP_UP_HELP);
        return 0;
    }

    let config: ReturnType<typeof loadMcpConfig>;
    try {
        config = loadMcpConfig(mcpEnvFromFlags(parsed.value));
    } catch (error) {
        errorLog(messageOf(error));
        return 1;
    }

    intro("Alexandria MCP server");
    let running: Awaited<ReturnType<typeof startMcpServer>>;
    try {
        running = await startMcpServer(config);
    } catch (error) {
        errorLog(`Could not start MCP server: ${messageOf(error)}`);
        outro("MCP server not started");
        return 1;
    }

    log.success(`MCP endpoint listening on http://${config.hostname}:${running.server.port}/mcp`);
    log.info("Read-only Postgres role; independent from the indexer HTTP API.");
    log.info(`Host allowlist: ${config.allowedHosts.join(", ")}`);
    log.info(`API auth: ${config.auth.enabled ? "enabled" : "disabled"}`);
    log.info("Press Ctrl+C to stop.");

    await new Promise<void>((resolve) => {
        let stopping = false;
        const shutdown = () => {
            if (stopping) {
                return;
            }
            stopping = true;
            log.info("Stopping MCP server...");
            void running.stop().finally(() => {
                outro("MCP server stopped");
                resolve();
            });
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
    });

    return 0;
}

export async function runCli(argv: string[]): Promise<number> {
    const [command, ...rest] = argv;

    if (command === undefined || command === "--help" || command === "-h" || command === "help") {
        console.log(ROOT_HELP);
        return 0;
    }

    if (command === "indexer") {
        const [subcommand, ...subArgs] = rest;

        if (subcommand === "up") {
            return runIndexerUp(subArgs);
        }
        if (subcommand === "--help" || subcommand === "-h") {
            console.log(INDEXER_HELP);
            return 0;
        }
        if (subcommand === undefined) {
            errorLog("Missing indexer command");
            console.error(`\n${INDEXER_HELP}`);
            return 1;
        }
        errorLog(`Unknown indexer command: ${subcommand}`);
        console.error(`\n${INDEXER_HELP}`);
        return 1;
    }

    if (command === "mcp") {
        const [subcommand, ...subArgs] = rest;

        if (subcommand === "up") {
            return runMcpUp(subArgs);
        }
        if (subcommand === "--help" || subcommand === "-h") {
            console.log(MCP_HELP);
            return 0;
        }
        if (subcommand === undefined) {
            errorLog("Missing mcp command");
            console.error(`\n${MCP_HELP}`);
            return 1;
        }
        errorLog(`Unknown mcp command: ${subcommand}`);
        console.error(`\n${MCP_HELP}`);
        return 1;
    }

    if (command.startsWith("-")) {
        errorLog(`Unknown option: ${command}`);
    } else {
        errorLog(`Unknown command: ${command}`);
    }
    console.error(`\n${ROOT_HELP}`);
    return 1;
}

if (import.meta.main) {
    const exitCode = await runCli(process.argv.slice(2));
    process.exit(exitCode);
}
