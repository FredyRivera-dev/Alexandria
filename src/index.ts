#!/usr/bin/env bun
import { intro, log, outro } from "@clack/prompts";
import type { IndexerUpFlags, ParseResult } from "@/types/cli";
import { messageOf } from "@/utils/errors";
import { loadIndexerConfig } from "./indexer/config";
import { startIndexer } from "./indexer/index";

const ROOT_HELP = `Alexandria — document indexing CLI

Usage:
  alexandria <command> [options]

Commands:
  indexer up [options]   Start the indexer HTTP API and worker

Options:
  -h, --help             Show help

Run "alexandria indexer up --help" for command options.`;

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
  --model <id>          LLM model for document cards and node summaries
                        (default: LLM_MODEL; when unset, LLM enrichment is disabled)
  --client <name>       LLM client: OpenAI | OpenAICompatible | Anthropic | Google | Meta
                        (default: LLM_CLIENT or OpenAICompatible)
  --base-url <url>      LLM API base URL (required for OpenAICompatible; default: LLM_BASE_URL)
  --api-key <key>       LLM API key (default: LLM_API_KEY)
  --port <port>         HTTP port (default: INDEXER_PORT or 3001)
  -h, --help            Show this help

Examples:
  alexandria indexer up --database-url postgres://postgres:postgres@127.0.0.1:5432/alexandria
  alexandria indexer up --client OpenAI --model gpt-4o-mini
  alexandria indexer up --model llama3.2 --base-url http://127.0.0.1:11434/v1 --api-key dummy

The remaining settings (OCR, file limits, docsJob dir, ...) come from environment
variables. See src/indexer/README.md for the full list.`;

const VALUE_FLAGS = new Set(["--database-url", "--model", "--client", "--base-url", "--api-key", "--port"]);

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

        if (!VALUE_FLAGS.has(name)) {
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
    log.info(
        `LLM enrichment: ${
            config.llm ? `${config.llm.client}/${config.llm.model}` : "disabled (fallback cards, no node summaries)"
        }`,
    );
    log.info(`Hosted OCR: ${config.ocr ? `enabled (${config.ocr.parseMode})` : "disabled"}`);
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
