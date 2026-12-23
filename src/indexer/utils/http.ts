import type { JsonObjectResult } from "@/types/indexer";

export async function readJsonObject(req: { json: () => Promise<unknown> }): Promise<JsonObjectResult> {
    let parsed: unknown;
    try {
        parsed = await req.json();
    } catch {
        return { ok: false, error: "Request body must be valid JSON" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "Request body must be a JSON object" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
}
