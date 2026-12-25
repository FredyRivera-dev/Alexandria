export type McpConfig = {
    databaseUrl: string;
    port: number;
    hostname: string;
    allowedHosts: string[];
    allowedOrigins: string[];
};

export type McpRequestHandler = {
    fetch: (request: Request) => Promise<Response>;
    close: () => Promise<void>;
};

export type RunningMcp = {
    config: McpConfig;
    server: ReturnType<typeof Bun.serve>;
    stop: () => Promise<void>;
};
