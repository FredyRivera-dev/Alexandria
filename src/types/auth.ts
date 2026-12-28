/** Optional static API-key authentication for the indexer API and MCP server. */
export type ApiKeyAuthConfig =
    | { enabled: false; apiKey: null }
    | { enabled: true; apiKey: string };
