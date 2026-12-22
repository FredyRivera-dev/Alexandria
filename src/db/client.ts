import { SQL } from "bun";

/**
 * Creates a Bun SQL client for a Postgres connection string.
 * Defaults to the DATABASE_URL environment variable.
 */
export function createDb(url: string | undefined = process.env.DATABASE_URL): SQL {
    if (!url) {
        throw new Error("DATABASE_URL is not set");
    }
    return new SQL(url);
}
