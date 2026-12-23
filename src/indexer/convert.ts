import { formatFromPath, toMarkdown } from "@firecrawl/anydoc";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { ConversionResult, ConvertDocumentOptions, ConvertErrorKind } from "@/types/indexer";
import { messageOf } from "@/utils/errors";

export class DocumentConversionError extends Error {
    readonly code: string;
    readonly kind: ConvertErrorKind;
    readonly retryable: boolean;
    readonly pages?: number[];
    readonly pageCount?: number;

    constructor(input: {
        code: string;
        message: string;
        kind: ConvertErrorKind;
        pages?: number[];
        pageCount?: number;
        cause?: unknown;
    }) {
        super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
        this.name = "DocumentConversionError";
        this.code = input.code;
        this.kind = input.kind;
        this.retryable = input.kind === "retryable";
        if (input.pages !== undefined) {
            this.pages = input.pages;
        }
        if (input.pageCount !== undefined) {
            this.pageCount = input.pageCount;
        }
    }
}

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".markdown"]);
const PERMANENT_ANYDOC_CODES = new Set([
    "unsupported",
    "malformed",
    "encrypted",
    "resourceLimit",
    "missingPart",
]);

function buildAnyDocOptions(options: ConvertDocumentOptions) {
    if (options.ocr !== "hosted") {
        return undefined;
    }
    return {
        ocr: "hosted" as const,
        ...(options.parseMode ? { parseMode: options.parseMode } : {}),
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
    };
}

function toDocumentConversionError(error: unknown): DocumentConversionError {
    if (error instanceof DocumentConversionError) {
        return error;
    }
    const raw = error as { code?: unknown; message?: unknown; pages?: unknown; pageCount?: unknown };
    const code = typeof raw?.code === "string" ? raw.code : "unknown";
    const message = typeof raw?.message === "string" && raw.message.trim() ? raw.message : String(error);

    if (code === "needsOcr") {
        const pages = Array.isArray(raw.pages)
            ? raw.pages.filter((page): page is number => typeof page === "number")
            : undefined;
        const pageCount = typeof raw.pageCount === "number" ? raw.pageCount : undefined;
        return new DocumentConversionError({
            code,
            kind: "needsOcr",
            message,
            ...(pages ? { pages } : {}),
            ...(pageCount !== undefined ? { pageCount } : {}),
            cause: error,
        });
    }

    if (PERMANENT_ANYDOC_CODES.has(code)) {
        return new DocumentConversionError({ code, kind: "permanent", message, cause: error });
    }

    if (code === "io") {
        return new DocumentConversionError({ code, kind: "retryable", message, cause: error });
    }

    if (code === "hosted") {
        const permanent = /rejected the api key|out of credits|invalid parsemode/i.test(message);
        return new DocumentConversionError({
            code,
            kind: permanent ? "permanent" : "retryable",
            message,
            cause: error,
        });
    }

    return new DocumentConversionError({ code, kind: "permanent", message, cause: error });
}

function ensureContent(markdown: string, format: string): ConversionResult {
    if (!markdown.trim()) {
        throw new DocumentConversionError({
            code: "malformed",
            kind: "permanent",
            message: "Document has no extractable text",
        });
    }
    return { markdown, format };
}

/**
 * Converts a local file to GitHub-Flavored Markdown using anydoc.
 * Plain text and Markdown files are read directly because anydoc does not support them.
 */
export async function convertDocument(
    filePath: string,
    options: ConvertDocumentOptions = {},
): Promise<ConversionResult> {
    const originalName = options.originalName ?? filePath;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

    let size: number;
    try {
        const info = await stat(filePath);
        if (!info.isFile()) {
            throw new DocumentConversionError({
                code: "io",
                kind: "permanent",
                message: `Not a file: ${filePath}`,
            });
        }
        size = info.size;
    } catch (error) {
        if (error instanceof DocumentConversionError) {
            throw error;
        }
        throw new DocumentConversionError({
            code: "io",
            kind: "retryable",
            message: `Could not read file: ${messageOf(error)}`,
            cause: error,
        });
    }

    if (size > maxBytes) {
        throw new DocumentConversionError({
            code: "tooLarge",
            kind: "permanent",
            message: `File is ${size} bytes, above the ${maxBytes} byte limit`,
        });
    }

    const ext = extname(originalName).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) {
        let text: string;
        try {
            text = await readFile(filePath, "utf8");
        } catch (error) {
            throw new DocumentConversionError({
                code: "io",
                kind: "retryable",
                message: `Could not read file: ${messageOf(error)}`,
                cause: error,
            });
        }
        return ensureContent(text, ext === ".txt" ? "text" : "markdown");
    }

    try {
        const markdown = await toMarkdown(filePath, buildAnyDocOptions(options));
        return ensureContent(markdown, formatFromPath(originalName) ?? "unknown");
    } catch (error) {
        throw toDocumentConversionError(error);
    }
}

export function formatConversionError(error: DocumentConversionError): string {
    if (error.code === "needsOcr" && error.pages && error.pages.length > 0) {
        const pages = error.pages.join(", ");
        const total = error.pageCount !== undefined ? ` of ${error.pageCount}` : "";
        return `${error.code}: pages ${pages}${total} need OCR (${error.message})`;
    }
    return `${error.code}: ${error.message}`;
}
