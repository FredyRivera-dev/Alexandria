import { createHash } from "node:crypto";
import type { TreeReviewDecision } from "@/types/ai";
import type { PublishNode, SectionNode } from "@/types/docs";
import type {
    BuildSectionTreeFromBlocksOptions,
    BuildSectionTreeOptions,
    ChunkSectionTreeOptions,
    ConvertedBlock,
    RawNode,
    StructureAssessment,
    StructureContext,
} from "@/types/indexer";
import { sanitizeForDb } from "@/utils/text";
import { estimateTokens } from "./utils/tokens";

export const DEFAULT_MAX_NODE_CHARS = 12000;

function cleanTitle(raw: string): string {
    return raw
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Headings must contain at least one letter or digit. Decorative rules
 * (`____`, `----`, `***`, ...) and empty markup are not section titles.
 */
function isSubstantiveHeading(title: string): boolean {
    return /[\p{L}\p{N}]/u.test(title);
}

/**
 * Returns the number of an ordered-list item at the start of a body (for
 * example `15) ...`, `(3) ...` or `2. ...`), or null when the body does not
 * start with one. Generic across languages and document types.
 */
export function leadingOrderedListNumber(text: string | null | undefined): number | null {
    if (!text) {
        return null;
    }
    const leading = text.trimStart().replace(/^[*_`~\s]+/, "");
    const match = /^\(?(\d{1,3})[.)]\s+\S/.exec(leading);
    if (!match) {
        return null;
    }
    const value = Number(match[1]);
    return Number.isInteger(value) && value > 0 ? value : null;
}

/** Whether text contains an ordered-list marker with the given number. */
export function containsOrderedListMarker(text: string | null | undefined, marker: number): boolean {
    if (!text || !Number.isInteger(marker) || marker < 1) {
        return false;
    }
    const pattern = new RegExp(`(?:^|[\\s;,(])\\(?${marker}[.)]\\s+\\S`);
    return pattern.test(text);
}

function headingLevel(structure: string): number | null {
    const match = /^h([1-6])$/.exec(structure);
    return match ? Number(match[1]) : null;
}

function joinMarkdownParts(a: string | null, b: string | null): string | null {
    const left = a?.trim() ?? "";
    const right = b?.trim() ?? "";
    if (!left) {
        return right || null;
    }
    if (!right) {
        return left;
    }
    return `${left}\n\n${right}`;
}

// ---------------------------------------------------------------------------
// Text splitting: keep chunks within a character budget at Markdown block
// boundaries (paragraphs, code fences, tables), falling back to lines, then
// sentences/words for single oversized blocks.
// ---------------------------------------------------------------------------

function splitLongLine(line: string, maxChars: number): string[] {
    if (line.length <= maxChars) {
        return [line];
    }
    const sentences = line.split(/(?<=[.!?…。！？;:])\s+/).filter((part) => part.trim().length > 0);
    if (sentences.length > 1) {
        const chunks: string[] = [];
        let current = "";
        for (const sentence of sentences) {
            if (sentence.length > maxChars) {
                if (current) {
                    chunks.push(current);
                    current = "";
                }
                chunks.push(...splitLongWords(sentence, maxChars));
                continue;
            }
            if (!current) {
                current = sentence;
            } else if (current.length + 1 + sentence.length <= maxChars) {
                current += " " + sentence;
            } else {
                chunks.push(current);
                current = sentence;
            }
        }
        if (current) {
            chunks.push(current);
        }
        return chunks;
    }
    return splitLongWords(line, maxChars);
}

function splitLongWords(text: string, maxChars: number): string[] {
    if (text.length <= maxChars) {
        return [text];
    }
    const words = text.split(/\s+/).filter(Boolean);
    const chunks: string[] = [];
    let current = "";
    const flush = () => {
        if (current) {
            chunks.push(current);
            current = "";
        }
    };
    for (const word of words) {
        if (word.length > maxChars) {
            flush();
            for (let offset = 0; offset < word.length; offset += maxChars) {
                const piece = word.slice(offset, offset + maxChars);
                if (piece) {
                    chunks.push(piece);
                }
            }
            continue;
        }
        if (!current) {
            current = word;
        } else if (current.length + 1 + word.length <= maxChars) {
            current += " " + word;
        } else {
            flush();
            current = word;
        }
    }
    flush();
    return chunks.length > 0 ? chunks : [text.slice(0, maxChars)];
}

function packLines(lines: string[], maxChars: number): string[] {
    const chunks: string[] = [];
    let current: string[] = [];
    let currentChars = 0;
    const flush = () => {
        const text = current.join("\n").trim();
        if (text) {
            chunks.push(text);
        }
        current = [];
        currentChars = 0;
    };
    for (const line of lines) {
        if (line.length > maxChars) {
            flush();
            chunks.push(...splitLongLine(line, maxChars));
            continue;
        }
        const nextChars = current.length === 0 ? line.length : currentChars + 1 + line.length;
        if (current.length > 0 && nextChars > maxChars) {
            flush();
        }
        current.push(line);
        currentChars = current.length === 1 ? line.length : currentChars + 1 + line.length;
    }
    flush();
    return chunks;
}

function isTableBlock(lines: string[]): boolean {
    if (lines.length < 2) {
        return false;
    }
    const first = lines[0] ?? "";
    const second = lines[1] ?? "";
    return first.includes("|") && second.includes("|") && /^[\s|:-]+$/.test(second) && second.includes("-");
}

function splitOversizedBlock(block: string, maxChars: number): string[] {
    const lines = block.split("\n");

    // Fenced code blocks: repeat the fence around each piece.
    const fenceOpen = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(lines[0] ?? "");
    const fenceClose = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[lines.length - 1] ?? "");
    if (fenceOpen && fenceClose && lines.length >= 2) {
        const openLine = lines[0]!;
        const closeLine = lines[lines.length - 1]!;
        const inner = lines.slice(1, -1);
        const overhead = openLine.length + closeLine.length + 2;
        const innerBudget = Math.max(40, maxChars - overhead);
        const pieces = inner.length > 0 ? packLines(inner, innerBudget) : [""];
        return pieces.map((piece) => `${openLine}\n${piece}${piece ? "\n" : ""}${closeLine}`);
    }

    // Markdown tables: repeat the header row on every piece.
    if (isTableBlock(lines)) {
        const header = lines.slice(0, 2);
        const headerText = header.join("\n");
        if (headerText.length + 1 < maxChars - 20) {
            const rows = lines.slice(2);
            const pieces: string[] = [];
            let currentRows: string[] = [];
            let currentChars = headerText.length;
            const flush = () => {
                if (currentRows.length > 0) {
                    pieces.push([headerText, ...currentRows].join("\n"));
                    currentRows = [];
                    currentChars = headerText.length;
                }
            };
            for (const row of rows) {
                if (row.length + headerText.length + 2 > maxChars) {
                    flush();
                    const split = splitLongLine(row, Math.max(20, maxChars - headerText.length - 1));
                    for (const part of split) {
                        pieces.push([headerText, part].join("\n"));
                    }
                    continue;
                }
                if (currentRows.length > 0 && currentChars + 1 + row.length > maxChars) {
                    flush();
                }
                currentRows.push(row);
                currentChars += 1 + row.length;
            }
            flush();
            if (pieces.length > 0) {
                return pieces;
            }
        }
    }

    return packLines(lines, maxChars);
}

function splitMarkdownBlocks(text: string): string[] {
    const lines = text.split("\n");
    const blocks: string[] = [];
    let current: string[] = [];
    let fence: { char: string; length: number } | null = null;

    const flush = () => {
        const block = current.join("\n").trim();
        if (block) {
            blocks.push(block);
        }
        current = [];
    };

    for (const line of lines) {
        if (fence) {
            current.push(line);
            const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
            if (close && close[1] && close[1][0] === fence.char && close[1].length >= fence.length) {
                fence = null;
            }
            continue;
        }
        const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (open && open[1]) {
            current.push(line);
            fence = { char: open[1][0]!, length: open[1].length };
            continue;
        }
        if (!line.trim()) {
            flush();
            continue;
        }
        current.push(line);
    }
    flush();
    return blocks;
}

/** Splits Markdown text into chunks of at most `maxChars` characters. */
export function splitTextIntoChunks(text: string, maxChars: number): string[] {
    const normalized = text.replace(/\r\n?/g, "\n").trim();
    if (!normalized) {
        return [];
    }
    const budget = Math.max(100, Math.floor(maxChars));
    if (normalized.length <= budget) {
        return [normalized];
    }

    const chunks: string[] = [];
    let current = "";
    const flush = () => {
        const value = current.trim();
        if (value) {
            chunks.push(value);
        }
        current = "";
    };
    const append = (piece: string) => {
        const value = piece.trim();
        if (!value) {
            return;
        }
        if (!current) {
            current = value;
            return;
        }
        if (current.length + 2 + value.length <= budget) {
            current += `\n\n${value}`;
            return;
        }
        flush();
        current = value;
    };

    for (const block of splitMarkdownBlocks(normalized)) {
        if (block.length <= budget) {
            append(block);
            continue;
        }
        flush();
        for (const piece of splitOversizedBlock(block, budget)) {
            append(piece);
        }
    }
    flush();
    return chunks.length > 0 ? chunks : [normalized];
}

// ---------------------------------------------------------------------------
// Markdown -> section tree
// ---------------------------------------------------------------------------

/**
 * Parses GFM Markdown into a section tree using ATX headings (outside code fences).
 * Each node's text is only its own body (before the next heading of any level);
 * child sections live in child nodes. Documents without headings become one node.
 */
export function parseSectionTree(markdown: string, options: BuildSectionTreeOptions): SectionNode[] {
    const source = sanitizeForDb(markdown.replace(/^\uFEFF/, ""));
    const lines = source.split(/\r?\n/);
    const totalLines = Math.max(lines.length, 1);
    const fallbackTitle = cleanTitle(options.fallbackTitle) || "Untitled";

    const topLevel: RawNode[] = [];
    const stack: RawNode[] = [];
    const preambleLines: string[] = [];
    let bodyTarget: RawNode | null = null;
    let bodyLines: string[] = [];
    let fence: { char: string; length: number } | null = null;

    const flushBody = () => {
        if (!bodyTarget) {
            bodyLines = [];
            return;
        }
        const text = bodyLines.join("\n").trim();
        bodyTarget.text = text || null;
        bodyLines = [];
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const lineNo = i + 1;

        if (fence) {
            const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
            if (close && close[1] && close[1][0] === fence.char && close[1].length >= fence.length) {
                fence = null;
            }
            if (bodyTarget) {
                bodyLines.push(line);
            } else {
                preambleLines.push(line);
            }
            continue;
        }

        const fenceOpen = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fenceOpen && fenceOpen[1]) {
            fence = { char: fenceOpen[1][0]!, length: fenceOpen[1].length };
            if (bodyTarget) {
                bodyLines.push(line);
            } else {
                preambleLines.push(line);
            }
            continue;
        }

        const heading = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
        if (heading && heading[1]) {
            const level = heading[1].length;
            const rawTitle = heading[2]!.replace(/[ \t]+#+[ \t]*$/, "").trim();
            const title = cleanTitle(rawTitle);
            if (!title || !isSubstantiveHeading(title)) {
                // Ignore decorative separator lines wrongly emitted as headings;
                // following content stays attached to the current section/preamble.
                continue;
            }

            flushBody();
            while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
                const closed = stack.pop()!;
                closed.endIndex = Math.max(closed.startIndex, lineNo - 1);
            }

            const parent = stack.length > 0 ? stack[stack.length - 1]! : null;
            const node: RawNode = {
                title,
                structure: `h${level}`,
                level,
                startIndex: lineNo,
                endIndex: totalLines,
                text: null,
                children: [],
            };
            if (parent) {
                parent.children.push(node);
            } else {
                topLevel.push(node);
            }
            stack.push(node);
            bodyTarget = node;
            bodyLines = [];
            continue;
        }

        if (bodyTarget) {
            bodyLines.push(line);
        } else {
            preambleLines.push(line);
        }
    }

    flushBody();
    while (stack.length > 0) {
        const open = stack.pop()!;
        open.endIndex = Math.max(open.startIndex, totalLines);
    }

    const preambleText = preambleLines.join("\n").trim();
    if (topLevel.length === 0) {
        topLevel.push({
            title: fallbackTitle,
            structure: "document",
            level: 0,
            startIndex: 1,
            endIndex: totalLines,
            text: preambleText || null,
            children: [],
        });
    } else if (preambleText) {
        const firstHeadingLine = topLevel[0]!.startIndex;
        topLevel.unshift({
            title: "Preamble",
            structure: "preamble",
            level: 0,
            startIndex: 1,
            endIndex: Math.max(1, firstHeadingLine - 1),
            text: preambleText,
            children: [],
        });
    }

    return toTempSectionNodes(topLevel);
}

/**
 * Builds a section tree directly from format-agnostic converted blocks.
 * Heading blocks come from the document's native structure, so paragraph
 * lines that merely look like `# heading` can never become headings.
 */
export function parseSectionTreeFromBlocks(
    blocks: ConvertedBlock[],
    options: BuildSectionTreeOptions,
): { sections: SectionNode[]; markdown: string } {
    const fallbackTitle = cleanTitle(options.fallbackTitle) || "Untitled";
    const lines: string[] = [];
    const topLevel: RawNode[] = [];
    const stack: RawNode[] = [];
    const preambleLines: string[] = [];
    let bodyTarget: RawNode | null = null;
    let bodyLines: string[] = [];
    let previousBlock = false;

    const flushBody = () => {
        if (!bodyTarget) {
            bodyLines = [];
            return;
        }
        const text = bodyLines.join("\n").trim();
        bodyTarget.text = text || null;
        bodyLines = [];
    };

    for (const rawBlock of blocks) {
        if (rawBlock.kind === "heading") {
            const text = cleanTitle(sanitizeForDb(rawBlock.text));
            if (!text || !isSubstantiveHeading(text)) {
                continue;
            }
            const level = Math.min(6, Math.max(1, Math.round(rawBlock.level || 1)));
            flushBody();
            if (previousBlock) {
                lines.push("");
            }
            const lineNo = lines.length + 1;
            lines.push(`${"#".repeat(level)} ${text}`);
            previousBlock = true;

            while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
                const closed = stack.pop()!;
                closed.endIndex = Math.max(closed.startIndex, lineNo - 1);
            }
            const parent = stack.length > 0 ? stack[stack.length - 1]! : null;
            const node: RawNode = {
                title: text,
                structure: `h${level}`,
                level,
                startIndex: lineNo,
                endIndex: lineNo,
                text: null,
                children: [],
            };
            if (parent) {
                parent.children.push(node);
            } else {
                topLevel.push(node);
            }
            stack.push(node);
            bodyTarget = node;
            bodyLines = [];
            continue;
        }

        const content = sanitizeForDb(rawBlock.markdown).replace(/\r\n?/g, "\n").trim();
        if (!content) {
            continue;
        }
        const contentLines = content.split("\n");
        if (previousBlock) {
            lines.push("");
            if (bodyTarget) {
                bodyLines.push("");
            } else {
                preambleLines.push("");
            }
        }
        for (const line of contentLines) {
            lines.push(line);
            if (bodyTarget) {
                bodyLines.push(line);
            } else {
                preambleLines.push(line);
            }
        }
        previousBlock = true;
    }

    flushBody();
    const totalLines = Math.max(lines.length, 1);
    while (stack.length > 0) {
        const open = stack.pop()!;
        open.endIndex = Math.max(open.startIndex, totalLines);
    }

    const preambleText = preambleLines.join("\n").trim();
    if (topLevel.length === 0) {
        topLevel.push({
            title: fallbackTitle,
            structure: "document",
            level: 0,
            startIndex: 1,
            endIndex: totalLines,
            text: preambleText || null,
            children: [],
        });
    } else if (preambleText) {
        const firstHeadingLine = topLevel[0]!.startIndex;
        topLevel.unshift({
            title: "Preamble",
            structure: "preamble",
            level: 0,
            startIndex: 1,
            endIndex: Math.max(1, firstHeadingLine - 1),
            text: preambleText,
            children: [],
        });
    }

    return { sections: toTempSectionNodes(topLevel), markdown: lines.join("\n") };
}

/** Full block-based build: parse blocks, optionally apply size chunking. */
export function buildSectionTreeFromBlocks(
    blocks: ConvertedBlock[],
    options: BuildSectionTreeFromBlocksOptions,
): { sections: SectionNode[]; markdown: string } {
    const parsed = parseSectionTreeFromBlocks(blocks, {
        fallbackTitle: options.fallbackTitle,
        maxChunkChars: options.maxNodeChars,
        maxNodeChars: options.maxNodeChars,
    });
    const markdown = options.markdown ?? parsed.markdown;
    if (options.chunk === false) {
        return { sections: parsed.sections, markdown };
    }
    return {
        sections: chunkSectionTree(parsed.sections, {
            maxNodeChars: options.maxNodeChars,
            markdown,
        }),
        markdown,
    };
}

/**
 * Evaluates generic signals that suggest the heading outline may not match
 * the real document structure. Domain-agnostic: flat heading distributions,
 * empty heading leaves, sentence-like headings, level jumps, and PDF/OCR
 * origins. Used to gate the optional LLM tree review.
 */
export function assessStructure(sections: SectionNode[], context: StructureContext): StructureAssessment {
    const headings: Array<{ node: SectionNode; level: number }> = [];

    const visit = (nodes: SectionNode[]) => {
        for (const node of nodes) {
            const level = headingLevel(node.structure);
            if (level !== null) {
                headings.push({ node, level });
            }
            visit(node.children);
        }
    };
    visit(sections);

    if (headings.length === 0) {
        return { needsReview: false, reasons: [] };
    }

    const reasons: string[] = [];

    const levelCounts = new Map<number, number>();
    for (const { level } of headings) {
        levelCounts.set(level, (levelCounts.get(level) ?? 0) + 1);
    }
    let dominantLevel = 1;
    let dominantCount = 0;
    for (const [level, count] of levelCounts) {
        if (count > dominantCount) {
            dominantCount = count;
            dominantLevel = level;
        }
    }
    if (headings.length >= 4 && dominantCount / headings.length >= 0.7) {
        reasons.push(`flat-headings:${dominantCount}/${headings.length}@h${dominantLevel}`);
    }

    let headingOnlyLeaves = 0;
    for (const { node } of headings) {
        if (!node.text?.trim() && node.children.length === 0) {
            headingOnlyLeaves += 1;
        }
    }
    if (headingOnlyLeaves >= 2 && headingOnlyLeaves / headings.length >= 0.12) {
        reasons.push(`heading-only-leaves:${headingOnlyLeaves}/${headings.length}`);
    }

    const suspicious = headings.filter(({ node }) => isSuspiciousHeadingTitle(node.title)).length;
    if (suspicious >= 2 || (headings.length >= 2 && suspicious / headings.length >= 0.1)) {
        reasons.push(`suspicious-headings:${suspicious}/${headings.length}`);
    }

    let levelJumps = 0;
    for (let i = 1; i < headings.length; i++) {
        if (headings[i]!.level - headings[i - 1]!.level > 1) {
            levelJumps += 1;
        }
    }
    if (levelJumps >= 2) {
        reasons.push(`level-jumps:${levelJumps}`);
    }

    let listContinuations = 0;
    for (let i = 1; i < headings.length; i++) {
        const node = headings[i]!.node;
        if (node.children.length > 0) {
            continue;
        }
        const current = leadingOrderedListNumber(node.text);
        if (
            current !== null &&
            current > 1 &&
            containsOrderedListMarker(headings[i - 1]!.node.text, current - 1)
        ) {
            listContinuations += 1;
        }
    }
    if (listContinuations > 0) {
        reasons.push(`list-continuations:${listContinuations}`);
    }

    if ((context.origin === "pdf" || context.ocr) && headings.length >= 2) {
        reasons.push(context.ocr ? "ocr-origin" : "pdf-origin");
    }

    return { needsReview: reasons.length > 0, reasons };
}

function isSuspiciousHeadingTitle(title: string): boolean {
    const value = title.trim();
    if (!value) {
        return true;
    }
    if (value.length > 140) {
        return true;
    }
    // Full sentences / clauses / colon labels are usually body text.
    if (/[.!?;:,]$/.test(value)) {
        return true;
    }
    // Page numbers, bare numerals or decorative separators.
    if (/^(?:page\s+|p\.?\s*)?\d{1,4}$/i.test(value)) {
        return true;
    }
    if (/^[-–\u2014\d\s|]+$/.test(value)) {
        return true;
    }
    // List enumerations like "1. ..." or "a) ...".
    if (/^(?:\d+|[a-zA-Z])[.)]\s+\S/.test(value)) {
        return true;
    }
    // Trailing footnote markers like "... (1)".
    if (/\(\s*\d+\s*\)$/.test(value)) {
        return true;
    }
    return false;
}

/** Converts raw nodes to SectionNodes with sequential temporary ids and metadata. */
function toTempSectionNodes(rawNodes: RawNode[]): SectionNode[] {
    let counter = 0;
    const convert = (nodes: RawNode[]): SectionNode[] =>
        nodes.map((raw) => {
            const nodeId = `n${String(++counter).padStart(4, "0")}`;
            const title = cleanTitle(raw.title) || "Untitled";
            const text = raw.text ? sanitizeForDb(raw.text).trim() || null : null;
            return {
                nodeId,
                title,
                summary: null,
                text,
                structure: raw.structure,
                startIndex: raw.startIndex,
                endIndex: Math.max(raw.startIndex, raw.endIndex),
                tokenCount: estimateTokens([title, text].filter(Boolean).join("\n")),
                children: convert(raw.children),
            };
        });
    return convert(rawNodes);
}

/** Recomputes temporary ids, sanitization and token counts after tree edits. */
function refreshTempMetadata(nodes: SectionNode[]): SectionNode[] {
    let counter = 0;
    const visit = (list: SectionNode[]): SectionNode[] =>
        list.map((node) => {
            const nodeId = `n${String(++counter).padStart(4, "0")}`;
            const title = sanitizeForDb(node.title).replace(/\s+/g, " ").trim() || "Untitled";
            const text = node.text ? sanitizeForDb(node.text).trim() || null : null;
            const children = visit(node.children);
            return {
                ...node,
                nodeId,
                title,
                summary: null,
                text,
                tokenCount: estimateTokens([title, text].filter(Boolean).join("\n")),
                children,
            };
        });
    return visit(nodes);
}

/**
 * Applies an LLM review of the heading outline: re-levels headings, merges
 * split titles into the previous heading, and demotes false headings to body
 * content of the previous section. The result uses temporary sequential ids;
 * call chunkSectionTree/buildSectionTree afterwards to finalize stable ids.
 */
export function applyTreeReview(sections: SectionNode[], decisions: TreeReviewDecision[]): SectionNode[] {
    const decisionMap = new Map<string, TreeReviewDecision>();
    for (const decision of decisions) {
        decisionMap.set(decision.nodeId, decision);
    }

    const flat: Array<{ node: SectionNode; level: number }> = [];
    const preambles: SectionNode[] = [];

    const visit = (nodes: SectionNode[]) => {
        for (const node of nodes) {
            const level = headingLevel(node.structure);
            if (level !== null) {
                flat.push({ node, level });
                visit(node.children);
            } else if (node.structure === "preamble" || node.structure === "document" || node.structure === "chunk") {
                preambles.push(node);
            } else {
                // Unknown structure: preserve as a level-1 heading rather than dropping it.
                flat.push({ node, level: 1 });
                visit(node.children);
            }
        }
    };
    visit(sections);

    type WorkNode = {
        title: string;
        text: string | null;
        structure: string;
        level: number;
        startIndex: number;
        endIndex: number;
        children: WorkNode[];
    };

    const kept: WorkNode[] = [];
    let previous: WorkNode | null = null;
    let preambleAppend: string | null = null;
    let preambleEnd = 1;

    for (const { node, level: originalLevel } of flat) {
        const decision = decisionMap.get(node.nodeId);
        const action = decision?.action ?? "heading";

        if (action === "merge_previous" && previous) {
            previous.title = `${previous.title} ${node.title}`.replace(/\s+/g, " ").trim();
            previous.text = joinMarkdownParts(previous.text, node.text);
            previous.endIndex = Math.max(previous.endIndex, node.endIndex);
            continue;
        }

        if (action === "body") {
            const bodyText = node.text ? `${node.title}\n\n${node.text}` : node.title;
            if (previous) {
                previous.text = joinMarkdownParts(previous.text, bodyText);
                previous.endIndex = Math.max(previous.endIndex, node.endIndex);
            } else {
                preambleAppend = joinMarkdownParts(preambleAppend, bodyText);
                preambleEnd = Math.max(preambleEnd, node.endIndex);
            }
            continue;
        }

        const requested = decision?.action === "heading" ? decision.level : undefined;
        const level = Math.min(6, Math.max(1, Math.round(requested ?? originalLevel)));
        const work: WorkNode = {
            title: node.title,
            text: node.text,
            structure: `h${level}`,
            level,
            startIndex: node.startIndex,
            endIndex: node.endIndex,
            children: [],
        };
        kept.push(work);
        previous = work;
    }

    const roots: WorkNode[] = [];
    const stack: WorkNode[] = [];
    for (const item of kept) {
        while (stack.length > 0 && stack[stack.length - 1]!.level >= item.level) {
            stack.pop();
        }
        const parent = stack[stack.length - 1];
        if (parent) {
            parent.children.push(item);
        } else {
            roots.push(item);
        }
        stack.push(item);
    }

    const fixEnds = (node: WorkNode): number => {
        let end = node.endIndex;
        for (const child of node.children) {
            end = Math.max(end, fixEnds(child));
        }
        node.endIndex = Math.max(node.startIndex, end);
        return node.endIndex;
    };
    roots.forEach(fixEnds);

    const convert = (node: WorkNode): SectionNode => ({
        nodeId: "",
        title: node.title,
        summary: null,
        text: node.text,
        structure: node.structure,
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        tokenCount: 0,
        children: node.children.map(convert),
    });

    const preambleNodes = preambles.map((node) => ({
        ...node,
        children: node.children.map((child) => ({ ...child })),
    }));
    if (preambleAppend) {
        if (preambleNodes.length > 0) {
            const first = preambleNodes[0]!;
            first.text = joinMarkdownParts(first.text, preambleAppend);
            first.endIndex = Math.max(first.endIndex, preambleEnd);
        } else {
            preambleNodes.unshift({
                nodeId: "",
                title: "Preamble",
                summary: null,
                text: preambleAppend,
                structure: "preamble",
                startIndex: 1,
                endIndex: Math.max(1, preambleEnd),
                tokenCount: 0,
                children: [],
            });
        }
    }

    const combined = [...preambleNodes, ...roots.map(convert)];
    return refreshTempMetadata(combined);
}

// ---------------------------------------------------------------------------
// Size-bounded chunks
// ---------------------------------------------------------------------------

function locateChunkRanges(
    markdownLines: string[] | null,
    node: SectionNode,
    parts: string[],
): Array<{ startIndex: number; endIndex: number }> {
    const fallback = { startIndex: node.startIndex, endIndex: node.endIndex };
    if (!markdownLines) {
        return parts.map(() => fallback);
    }
    const startBound = Math.max(0, node.startIndex - 1);
    const endBound = Math.min(markdownLines.length, Math.max(node.endIndex, node.startIndex));
    let cursor = startBound;
    const ranges: Array<{ startIndex: number; endIndex: number }> = [];

    for (const part of parts) {
        const partLines = part
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        if (partLines.length === 0) {
            ranges.push(fallback);
            continue;
        }
        let first = -1;
        for (let i = cursor; i < endBound; i++) {
            if (markdownLines[i]!.trim() === partLines[0]) {
                first = i;
                break;
            }
        }
        if (first === -1) {
            ranges.push(fallback);
            continue;
        }
        let last = first;
        let searchFrom = first + 1;
        for (let li = 1; li < partLines.length; li++) {
            let found = -1;
            for (let i = searchFrom; i < endBound; i++) {
                if (markdownLines[i]!.trim() === partLines[li]) {
                    found = i;
                    break;
                }
            }
            if (found !== -1) {
                last = found;
                searchFrom = found + 1;
            }
        }
        ranges.push({ startIndex: first + 1, endIndex: last + 1 });
        cursor = last + 1;
    }
    return ranges;
}

function makeChunkNode(
    title: string,
    text: string,
    range: { startIndex: number; endIndex: number },
): SectionNode {
    return {
        nodeId: "",
        title,
        summary: null,
        text,
        structure: "chunk",
        startIndex: range.startIndex,
        endIndex: range.endIndex,
        tokenCount: estimateTokens(`${title}\n${text}`),
        children: [],
    };
}

function chunkNodes(
    nodes: SectionNode[],
    maxChars: number,
    markdownLines: string[] | null,
): SectionNode[] {
    const result: SectionNode[] = [];

    for (const node of nodes) {
        const text = node.text?.trim();
        const isRootChunkable =
            (node.structure === "document" || node.structure === "preamble") &&
            node.children.length === 0 &&
            text &&
            text.length > maxChars;

        if (isRootChunkable) {
            const parts = splitTextIntoChunks(text, maxChars);
            const ranges = locateChunkRanges(markdownLines, node, parts);
            parts.forEach((part, index) => {
                result.push(makeChunkNode(`${node.title} (Part ${index + 1})`, part, ranges[index]!));
            });
            continue;
        }

        const processedChildren = chunkNodes(node.children, maxChars, markdownLines);
        if (text && text.length > maxChars) {
            const parts = splitTextIntoChunks(text, maxChars);
            const ranges = locateChunkRanges(markdownLines, node, parts);
            const chunkChildren = parts.map((part, index) =>
                makeChunkNode(`${node.title} (Part ${index + 1})`, part, ranges[index]!),
            );
            result.push({
                ...node,
                text: null,
                tokenCount: estimateTokens(node.title),
                children: [...chunkChildren, ...processedChildren],
            });
            continue;
        }

        result.push({ ...node, children: processedChildren });
    }

    return result;
}

/** Applies the maximum node size invariant to every node that has text. */
export function chunkSectionTree(
    sections: SectionNode[],
    options: ChunkSectionTreeOptions = {},
): SectionNode[] {
    const maxChars = Math.max(100, options.maxNodeChars ?? DEFAULT_MAX_NODE_CHARS);
    const markdownLines = options.markdown ? options.markdown.split(/\r?\n/) : null;
    const chunked = chunkNodes(sections, maxChars, markdownLines);
    return assignStableNodeIds(chunked);
}

// ---------------------------------------------------------------------------
// Stable node ids
// ---------------------------------------------------------------------------

function hashText(text: string): string {
    return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/**
 * Derives deterministic node ids from the structural path (ancestor titles +
 * sibling occurrence). Unchanged sections keep their id across reindexing even
 * if unrelated sections are added or removed. Synthetic chunks hash their text
 * so citations follow the actual content.
 */
function assignStableNodeIds(sections: SectionNode[]): SectionNode[] {
    const used = new Set<string>();
    const makeId = (key: string): string => {
        const base = `n${createHash("sha256").update(key).digest("hex").slice(0, 10)}`;
        let id = base;
        let suffix = 2;
        while (used.has(id)) {
            id = `${base}-${suffix++}`;
        }
        used.add(id);
        return id;
    };

    const visit = (nodes: SectionNode[], parentKey: string): SectionNode[] => {
        const titleCounts = new Map<string, number>();
        return nodes.map((node) => {
            const title = node.title.trim();
            const occurrence = titleCounts.get(title) ?? 0;
            titleCounts.set(title, occurrence + 1);
            const chunkSuffix = node.structure === "chunk" ? `#chunk#${hashText(node.text ?? "")}` : "";
            const key = `${parentKey}\u0000${title}\u0000${occurrence}${chunkSuffix}`;
            const nodeId = makeId(key);
            return {
                ...node,
                nodeId,
                children: visit(node.children, key),
            };
        });
    };

    return visit(sections, "$root");
}

/**
 * Full structure build: parse Markdown, apply the node-size invariant and
 * assign stable ids. Use parseSectionTree + applyTreeReview + chunkSectionTree
 * when an LLM review of the outline runs in between.
 */
export function buildSectionTree(markdown: string, options: BuildSectionTreeOptions): SectionNode[] {
    const parsed = parseSectionTree(markdown, options);
    if (options.chunk === false) {
        return parsed;
    }
    return chunkSectionTree(parsed, {
        maxNodeChars: options.maxNodeChars ?? options.maxChunkChars,
        markdown,
    });
}

/** Flattens the section tree into the parent/child rows expected by publishDocument. */
export function flattenSections(
    nodes: SectionNode[],
    summaries?: Map<string, string> | null,
): PublishNode[] {
    const result: PublishNode[] = [];
    const visit = (list: SectionNode[], parentId: string | null, depth: number) => {
        list.forEach((node, position) => {
            const rawSummary = summaries?.get(node.nodeId) ?? node.summary;
            const summary = rawSummary ? sanitizeForDb(rawSummary).trim() || null : null;
            result.push({
                nodeId: node.nodeId,
                parentId,
                position,
                depth,
                title: node.title,
                summary,
                text: node.text,
                structure: node.structure,
                startIndex: node.startIndex,
                endIndex: node.endIndex,
                tokenCount: node.tokenCount,
            });
            visit(node.children, node.nodeId, depth + 1);
        });
    };
    visit(nodes, null, 0);
    return result;
}
