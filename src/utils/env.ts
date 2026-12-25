export type IntegerBounds = {
    min: number;
    max?: number;
};

/** Parses an integer environment variable, falling back when it is unset or blank. */
export function parseInteger(
    raw: string | undefined,
    fallback: number,
    name: string,
    bounds: IntegerBounds,
): number {
    const trimmed = raw?.trim();
    if (!trimmed) {
        return fallback;
    }
    if (!/^\d+$/.test(trimmed)) {
        throw new Error(`${name} must be an integer, got "${raw}"`);
    }
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < bounds.min || (bounds.max !== undefined && value > bounds.max)) {
        throw new Error(`${name} is out of range: ${raw}`);
    }
    return value;
}

/** Parses a boolean environment variable ("true"/"false"/"1"/"0"), falling back when unset or blank. */
export function parseBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
    const trimmed = raw?.trim().toLowerCase();
    if (!trimmed) {
        return fallback;
    }
    if (trimmed === "true" || trimmed === "1") {
        return true;
    }
    if (trimmed === "false" || trimmed === "0") {
        return false;
    }
    throw new Error(`${name} must be true or false, got "${raw}"`);
}

/** Parses a comma-separated list, returning null when no non-empty entries exist. */
export function parseList(raw: string | undefined): string[] | null {
    const values =
        raw
            ?.split(",")
            .map((value) => value.trim())
            .filter(Boolean) ?? [];
    return values.length > 0 ? values : null;
}
