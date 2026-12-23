import type { PublishNode, SectionNode } from "@/types/docs";
import type { BuildSectionTreeOptions, RawChunk, RawNode } from "@/types/indexer";
import { sanitizeForDb } from "@/utils/text";
import { estimateTokens } from "./utils/tokens";

const DEFAULT_MAX_CHUNK_CHARS = 6000;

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

function splitLinesIntoChunks(lines: string[], firstLineNumber: number, maxChars: number): RawChunk[] {
    const chunks: RawChunk[] = [];
    let current: string[] = [];
    let currentChars = 0;
    let currentStart = firstLineNumber;
    let currentEnd = firstLineNumber;

    const flush = () => {
        if (current.length === 0) {
            return;
        }
        const text = current.join("\n").trim();
        if (text) {
            chunks.push({ text, startIndex: currentStart, endIndex: currentEnd });
        }
        current = [];
        currentChars = 0;
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const lineNo = firstLineNumber + i;

        if (line.length > maxChars) {
            flush();
            for (let offset = 0; offset < line.length; offset += maxChars) {
                const piece = line.slice(offset, offset + maxChars).trim();
                if (piece) {
                    chunks.push({ text: piece, startIndex: lineNo, endIndex: lineNo });
                }
            }
            continue;
        }

        if (current.length === 0) {
            if (!line.trim()) {
                continue;
            }
            currentStart = lineNo;
            current.push(line);
            currentChars = line.length;
        } else {
            if (currentChars + line.length + 1 > maxChars) {
                flush();
                if (!line.trim()) {
                    continue;
                }
                currentStart = lineNo;
                current.push(line);
                currentChars = line.length;
            } else {
                current.push(line);
                currentChars += line.length + 1;
            }
        }
        if (line.trim()) {
            currentEnd = lineNo;
        }
    }

    flush();
    return chunks;
}

/**
 * Parses GFM Markdown into a section tree using ATX headings (outside code fences).
 * Each node's text is only its own body (before the next heading of any level);
 * child sections live in child nodes. Documents without headings become one node,
 * or sibling chunk nodes when they exceed maxChunkChars.
 */
export function buildSectionTree(markdown: string, options: BuildSectionTreeOptions): SectionNode[] {
    const source = sanitizeForDb(markdown.replace(/^\uFEFF/, ""));
    const lines = source.split(/\r?\n/);
    const totalLines = Math.max(lines.length, 1);
    const fallbackTitle = cleanTitle(options.fallbackTitle) || "Untitled";
    const maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;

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
            const title = cleanTitle(rawTitle) || "Untitled";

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
        const chunks = splitLinesIntoChunks(preambleLines, 1, maxChunkChars);
        if (chunks.length === 0) {
            topLevel.push({
                title: fallbackTitle,
                structure: "document",
                level: 0,
                startIndex: 1,
                endIndex: totalLines,
                text: null,
                children: [],
            });
        } else if (chunks.length === 1) {
            const chunk = chunks[0]!;
            topLevel.push({
                title: fallbackTitle,
                structure: "document",
                level: 0,
                startIndex: chunk.startIndex,
                endIndex: chunk.endIndex,
                text: chunk.text,
                children: [],
            });
        } else {
            chunks.forEach((chunk, index) => {
                topLevel.push({
                    title: `${fallbackTitle} (Part ${index + 1})`,
                    structure: "chunk",
                    level: 0,
                    startIndex: chunk.startIndex,
                    endIndex: chunk.endIndex,
                    text: chunk.text,
                    children: [],
                });
            });
        }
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

    let counter = 0;
    const finalize = (rawNodes: RawNode[]): SectionNode[] =>
        rawNodes.map((raw) => {
            const nodeId = `n${String(++counter).padStart(4, "0")}`;
            const title = sanitizeForDb(raw.title).trim() || "Untitled";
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
                children: finalize(raw.children),
            };
        });

    return finalize(topLevel);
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
