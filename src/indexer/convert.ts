import {
    formatFromBytes,
    formatFromPath,
    toDocument,
    toMarkdown,
    type Block,
    type Document as AnyDocDocument,
    type Inline,
    type Note,
    type Table,
} from "@firecrawl/anydoc";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type {
    ConversionResult,
    ConvertDocumentOptions,
    ConvertErrorKind,
    ConvertedBlock,
} from "@/types/indexer";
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

function ensureContent(markdown: string, format: string): string {
    if (!markdown.trim()) {
        throw new DocumentConversionError({
            code: "malformed",
            kind: "permanent",
            message: "Document has no extractable text",
        });
    }
    return markdown;
}

// ---------------------------------------------------------------------------
// anydoc document model -> format-agnostic blocks -> GitHub-Flavored Markdown
// ---------------------------------------------------------------------------

function str(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function renderInline(inline: Inline): string {
    switch (String(inline.kind)) {
        case "text": {
            const text = str(inline.text);
            if (!text) {
                return "";
            }
            if (inline.style?.code) {
                return `\`${text.replace(/`/g, "\\`")}\``;
            }
            if (inline.style?.bold && inline.style?.italic) {
                return `***${text}***`;
            }
            if (inline.style?.bold) {
                return `**${text}**`;
            }
            if (inline.style?.italic) {
                return `*${text}*`;
            }
            if (inline.style?.strike) {
                return `~~${text}~~`;
            }
            return text;
        }
        case "link": {
            const label = renderInlines(inline.content ?? []);
            const target = inline.target;
            if (!target) {
                return label;
            }
            if (String(target.kind) === "anchor") {
                return label;
            }
            const href = str(target.value);
            if (!href) {
                return label;
            }
            return `[${label || href}](${href})`;
        }
        case "image": {
            const alt = str(inline.alt);
            const source = inline.source;
            if (source && String(source.kind) === "external" && source.url) {
                return `![${alt}](${source.url})`;
            }
            return alt;
        }
        case "anchor":
            return "";
        case "noteRef": {
            const noteId = str(inline.noteId);
            return noteId ? `[^${noteId}]` : "";
        }
        case "lineBreak":
            return "\n";
        case "math": {
            const text = str(inline.text);
            return text ? `$${text}$` : "";
        }
        case "checkbox":
            return inline.checked ? "[x] " : "[ ] ";
        default:
            return str(inline.text);
    }
}

function renderInlines(inlines: Inline[]): string {
    return inlines
        .map(renderInline)
        .join("")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n[ \t]+/g, "\n")
        .trim();
}

function plainInline(inline: Inline): string {
    switch (String(inline.kind)) {
        case "text":
            return str(inline.text);
        case "link":
            return (inline.content ?? []).map(plainInline).join("");
        case "image":
            return str(inline.alt);
        case "math":
            return str(inline.text);
        case "lineBreak":
            return " ";
        case "noteRef":
            return "";
        case "anchor":
            return "";
        case "checkbox":
            return "";
        default:
            return str(inline.text);
    }
}

function plainInlines(inlines: Inline[]): string {
    return inlines
        .map(plainInline)
        .join("")
        .replace(/\s+/g, " ")
        .trim();
}

function clampLevel(level: number | undefined): number {
    if (!level || !Number.isFinite(level)) {
        return 1;
    }
    return Math.min(6, Math.max(1, Math.round(level)));
}

function toRoman(value: number): string {
    const numerals: Array<[number, string]> = [
        [1000, "m"],
        [900, "cm"],
        [500, "d"],
        [400, "cd"],
        [100, "c"],
        [90, "xc"],
        [50, "l"],
        [40, "xl"],
        [10, "x"],
        [9, "ix"],
        [5, "v"],
        [4, "iv"],
        [1, "i"],
    ];
    let remaining = Math.max(1, Math.floor(value));
    let result = "";
    for (const [amount, symbol] of numerals) {
        while (remaining >= amount) {
            result += symbol;
            remaining -= amount;
        }
    }
    return result;
}

function toAlpha(value: number, uppercase: boolean): string {
    let remaining = Math.max(1, Math.floor(value));
    let result = "";
    while (remaining > 0) {
        remaining -= 1;
        result = String.fromCharCode(97 + (remaining % 26)) + result;
        remaining = Math.floor(remaining / 26);
    }
    return uppercase ? result.toUpperCase() : result;
}

function listMarker(kind: string, index: number): string {
    switch (kind) {
        case "decimal":
            return `${index}.`;
        case "lowerAlpha":
            return `${toAlpha(index, false)}.`;
        case "upperAlpha":
            return `${toAlpha(index, true)}.`;
        case "lowerRoman":
            return `${toRoman(index)}.`;
        case "upperRoman":
            return `${toRoman(index).toUpperCase()}.`;
        default:
            return "-";
    }
}

function indentContinuation(text: string, prefix: string): string {
    const [first = "", ...rest] = text.split("\n");
    if (rest.length === 0) {
        return first;
    }
    return [first, ...rest.map((line) => (line.length > 0 ? prefix + line : line))].join("\n");
}

function maxBacktickRun(text: string): number {
    let max = 0;
    for (const match of text.matchAll(/`+/g)) {
        max = Math.max(max, match[0].length);
    }
    return max;
}

function escapeTableCell(text: string): string {
    return text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>").trim();
}

function renderLayoutTable(table: Table, notes: Note[]): string {
    const parts: string[] = [];
    for (const row of table.grid) {
        for (const slot of row) {
            if (String(slot.kind) !== "origin" || !slot.cell) {
                continue;
            }
            const rendered = renderBlocks(slot.cell.blocks, notes);
            if (rendered) {
                parts.push(rendered);
            }
        }
    }
    return parts.join("\n\n");
}

function renderDataTable(table: Table, notes: Note[]): string {
    const rawRows = table.grid.map((row) =>
        row.map((slot) => {
            if (String(slot.kind) !== "origin" || !slot.cell) {
                return "";
            }
            return escapeTableCell(renderBlocks(slot.cell.blocks, notes));
        }),
    );
    if (rawRows.length === 0) {
        return "";
    }
    const width = rawRows.reduce((max, row) => Math.max(max, row.length), 0);
    if (width === 0) {
        return "";
    }
    const rows = rawRows.map((row) => {
        const copy = row.slice();
        while (copy.length < width) {
            copy.push("");
        }
        return copy;
    });
    const [header, ...body] = rows;
    if (!header) {
        return "";
    }
    const lines = [
        `| ${header.join(" | ")} |`,
        `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
        ...body.map((row) => `| ${row.join(" | ")} |`),
    ];
    return lines.join("\n");
}

function renderList(
    list: { marker?: unknown; start?: number; items: Array<{ blocks: Block[]; markerLabel?: string }> },
    notes: Note[],
): string {
    const kind = String(list.marker ?? "bullet");
    const start = typeof list.start === "number" && Number.isFinite(list.start) ? list.start : 1;
    const ordered = kind !== "bullet";
    const lines: string[] = [];
    list.items.forEach((item, index) => {
        const body = renderBlocks(item.blocks, notes);
        if (!body) {
            return;
        }
        const marker = item.markerLabel
            ? item.markerLabel.trim()
            : ordered
              ? listMarker(kind, start + index)
              : "-";
        const prefix = `${marker} `;
        const indent = " ".repeat(prefix.length);
        const indented = indentContinuation(body, indent);
        const [first = "", ...rest] = indented.split("\n");
        lines.push(`${prefix}${first}`);
        for (const line of rest) {
            lines.push(line);
        }
    });
    return lines.join("\n");
}

function renderBlock(block: Block, notes: Note[]): string {
    switch (String(block.kind)) {
        case "heading": {
            const text = plainInlines(block.content ?? []);
            return text ? `${"#".repeat(clampLevel(block.level))} ${text}` : "";
        }
        case "paragraph": {
            return renderInlines(block.content ?? []);
        }
        case "list": {
            return block.list ? renderList(block.list, notes) : "";
        }
        case "table": {
            if (!block.table) {
                return "";
            }
            if (String(block.table.kind) === "layout") {
                return renderLayoutTable(block.table, notes);
            }
            return renderDataTable(block.table, notes);
        }
        case "blockQuote": {
            const inner = renderBlocks(block.blocks ?? [], notes);
            if (!inner) {
                return "";
            }
            return inner
                .split("\n")
                .map((line) => (line.length > 0 ? `> ${line}` : ">"))
                .join("\n");
        }
        case "codeBlock": {
            const text = str(block.text).replace(/\n$/, "");
            if (!text) {
                return "";
            }
            const fence = "`".repeat(Math.max(3, maxBacktickRun(text) + 1));
            const lang = str(block.lang).trim();
            return `${fence}${lang}\n${text}\n${fence}`;
        }
        case "rule":
            return "---";
        case "math": {
            const text = str(block.text).trim();
            return text ? `$$\n${text}\n$$` : "";
        }
        default:
            return "";
    }
}

function renderBlocks(blocks: Block[], notes: Note[]): string {
    return blocks
        .map((block) => renderBlock(block, notes).trim())
        .filter((part) => part.length > 0)
        .join("\n\n");
}

/** Converts anydoc's structured document model into format-agnostic blocks. */
export function blocksFromAnyDoc(document: AnyDocDocument): ConvertedBlock[] {
    const result: ConvertedBlock[] = [];
    for (const block of document.blocks) {
        if (String(block.kind) === "heading") {
            const text = plainInlines(block.content ?? []);
            if (text) {
                result.push({ kind: "heading", level: clampLevel(block.level), text });
                continue;
            }
        }
        const markdown = renderBlock(block, document.notes).trim();
        if (markdown) {
            result.push({ kind: "content", markdown });
        }
    }
    for (const note of document.notes) {
        const body = renderBlocks(note.blocks, document.notes).trim();
        if (body) {
            result.push({
                kind: "content",
                markdown: `[^${note.id}]: ${body.replace(/\n/g, "\n    ")}`,
            });
        }
    }
    return result;
}

/** Renders converted blocks back to GitHub-Flavored Markdown. */
export function renderConvertedBlocks(blocks: ConvertedBlock[]): string {
    return blocks
        .map((block) => (block.kind === "heading" ? `${"#".repeat(block.level)} ${block.text}` : block.markdown))
        .join("\n\n");
}

/**
 * Converts a local file to GitHub-Flavored Markdown plus (when available)
 * native blocks from anydoc's document model.
 *
 * Structured formats (DOCX, PPTX, XLSX, ODT/ODS/ODP, EPUB, RTF, CSV, ...) go
 * through `toDocument` so headings come from the document's own structure and
 * tables/lists are rendered deterministically. PDFs (and hosted OCR) stay on
 * the Markdown pipeline because anydoc's document model does not support them.
 * Plain text and Markdown files are read directly.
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
        const format = ext === ".txt" ? "text" : "markdown";
        return {
            markdown: ensureContent(text, format),
            format,
            origin: "markdown",
            blocks: null,
            ocr: false,
        };
    }

    let bytes: Buffer;
    try {
        bytes = await readFile(filePath);
    } catch (error) {
        throw new DocumentConversionError({
            code: "io",
            kind: "retryable",
            message: `Could not read file: ${messageOf(error)}`,
            cause: error,
        });
    }
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const detected = formatFromBytes(view) ?? formatFromPath(originalName);
    const formatName = detected ? String(detected) : "unknown";

    // PDFs have no document-model conversion; hosted OCR is only available on toMarkdown.
    if (formatName === "pdf" || options.ocr === "hosted") {
        try {
            const markdown = await toMarkdown(filePath, buildAnyDocOptions(options));
            return {
                markdown: ensureContent(markdown, formatName),
                format: formatName,
                origin: formatName === "pdf" ? "pdf" : "markdown",
                blocks: null,
                ocr: options.ocr === "hosted",
            };
        } catch (error) {
            throw toDocumentConversionError(error);
        }
    }

    try {
        const doc = await toDocument(bytes, detected ?? undefined);
        const blocks = blocksFromAnyDoc(doc);
        const markdown = renderConvertedBlocks(blocks);
        return {
            markdown: ensureContent(markdown, formatName),
            format: formatName,
            origin: "document",
            blocks,
            ocr: false,
        };
    } catch (error) {
        const converted = toDocumentConversionError(error);
        if (converted.code !== "unsupported") {
            throw converted;
        }
    }

    // Fallback for formats/containers without a document model: Markdown pipeline.
    try {
        const markdown = await toMarkdown(filePath, buildAnyDocOptions(options));
        return {
            markdown: ensureContent(markdown, formatName),
            format: formatName,
            origin: "markdown",
            blocks: null,
            ocr: false,
        };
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
