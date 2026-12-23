export type IndexerUpFlags = {
    help: boolean;
    databaseUrl?: string;
    model?: string;
    client?: string;
    baseUrl?: string;
    apiKey?: string;
    port?: string;
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };
