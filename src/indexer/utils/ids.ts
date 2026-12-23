import { randomUUID } from "node:crypto";
import { slugify } from "@/utils/text";

/** Generates a URL-safe document id from the original filename plus a random suffix. */
export function generateDocId(originalName: string): string {
    const base = originalName.replace(/\.[^.]+$/, "");
    return `${slugify(base) || "doc"}-${randomUUID().slice(0, 8)}`;
}

/** Parses a positive safe integer job id from a route param. */
export function parseJobId(raw: string | undefined): number | null {
    if (!raw || !/^\d+$/.test(raw)) {
        return null;
    }
    const id = Number(raw);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}
