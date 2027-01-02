export type IndexerUpFlags = {
    help: boolean;
    databaseUrl?: string;
    model?: string;
    client?: string;
    baseUrl?: string;
    apiKey?: string;
    port?: string;
    concurrency?: string;
    authEnabled?: boolean;
    authKey?: string;
};

export type McpUpFlags = {
    help: boolean;
    readerDatabaseUrl?: string;
    port?: string;
    host?: string;
    authEnabled?: boolean;
    authKey?: string;
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };
