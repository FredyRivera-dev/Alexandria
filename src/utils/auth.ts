import { createHash, timingSafeEqual } from "node:crypto";
import type { ApiKeyAuthConfig } from "@/types/auth";
import { parseBoolean } from "./env";

/** Challenge sent with 401 responses from the indexer HTTP API. */
export const API_KEY_CHALLENGE = 'Bearer realm="alexandria"';

/** Loads an optional API-key auth configuration from `*_AUTH_ENABLED` and `*_API_KEY` env vars. */
export function loadApiKeyAuth(
    env: Record<string, string | undefined>,
    options: { enabledVar: string; apiKeyVar: string },
): ApiKeyAuthConfig {
    const enabled = parseBoolean(env[options.enabledVar], false, options.enabledVar);
    if (!enabled) {
        return { enabled: false, apiKey: null };
    }

    const apiKey = env[options.apiKeyVar]?.trim();
    if (!apiKey) {
        throw new Error(`${options.apiKeyVar} is required when ${options.enabledVar} is enabled`);
    }
    if (/[\s\u0000-\u001f\u007f]/.test(apiKey)) {
        throw new Error(`${options.apiKeyVar} must not contain whitespace or control characters`);
    }
    return { enabled: true, apiKey };
}

/** Extracts the token from a `Authorization: Bearer <token>` header, or null when absent/malformed. */
export function extractBearerToken(request: Request): string | null {
    const header = request.headers.get("authorization");
    if (!header) {
        return null;
    }
    const match = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
    return match?.[1] ?? null;
}

/** Constant-time comparison of two API keys (hashing first hides length differences). */
export function apiKeysMatch(provided: string, expected: string): boolean {
    const digest = (value: string) => createHash("sha256").update(value).digest();
    return timingSafeEqual(digest(provided), digest(expected));
}

/** True when the request carries `Authorization: Bearer <apiKey>`. */
export function isAuthorizedApiKey(request: Request, apiKey: string): boolean {
    const provided = extractBearerToken(request);
    return provided !== null && apiKeysMatch(provided, apiKey);
}
