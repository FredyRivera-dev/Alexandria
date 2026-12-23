export function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** True when the error is a Postgres unique violation (SQLSTATE 23505). */
export function isUniqueViolation(error: unknown): boolean {
    return typeof error === "object" && error !== null && (error as { errno?: unknown }).errno === "23505";
}
