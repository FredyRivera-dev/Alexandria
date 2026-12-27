import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateDocumentCard, normalizeLanguage, reviewDocumentTree } from "../src/indexer/ai/gen";
import { parseSectionTree } from "../src/indexer/structure";
import type { SectionNode } from "../src/types/docs";
import { parsePromptJsonArray, startMockLlm } from "./helpers/mock-llm";

function findNode(nodes: SectionNode[], title: string): SectionNode | undefined {
    for (const node of nodes) {
        if (node.title === title) {
            return node;
        }
        const nested = findNode(node.children, title);
        if (nested) {
            return nested;
        }
    }
    return undefined;
}

function nonWhitespace(nodes: SectionNode[]): string {
    const parts: string[] = [];
    const visit = (list: SectionNode[]) => {
        for (const node of list) {
            parts.push(node.title, node.text ?? "");
            visit(node.children);
        }
    };
    visit(nodes);
    return parts.join("").replace(/\s+/g, "");
}

describe("normalizeLanguage", () => {
    test("normalizes ISO tags, 3-letter aliases and unknown values", () => {
        expect(normalizeLanguage("es")).toBe("es");
        expect(normalizeLanguage("ES-es")).toBe("es");
        expect(normalizeLanguage("spa")).toBe("es");
        expect(normalizeLanguage("eng")).toBe("en");
        expect(normalizeLanguage("jpn")).toBe("ja");
        expect(normalizeLanguage("zho")).toBe("zh");
        expect(normalizeLanguage("eo")).toBe("eo");
        expect(normalizeLanguage("xyz")).toBe("und");
        expect(normalizeLanguage("")).toBe("und");
        expect(normalizeLanguage(null)).toBe("und");
        expect(normalizeLanguage("und")).toBe("und");
    });
});

describe("LLM tree review and card", () => {
    let mock: ReturnType<typeof startMockLlm>;
    let mode: "ok" | "empty" | "error" = "ok";

    const documentMarkdown = [
        "# Libro",
        "intro",
        "",
        "## EL CUERPO",
        "",
        "## ELECTORAL",
        "texto electoral",
        "",
        "## Una ley especial regulará esta materia.",
        "más cuerpo",
        "",
        "## Detalle",
        "contenido detalle",
    ].join("\n");

    beforeAll(() => {
        mock = startMockLlm(({ system, user }) => {
            if (system.includes("review the heading outline")) {
                if (mode === "error") {
                    return { status: 400 };
                }
                if (mode === "empty") {
                    return JSON.stringify({ decisions: [] });
                }
                const items = parsePromptJsonArray<{ nodeId: string; title: string }>(
                    user,
                    "Heading candidates (JSON):\n",
                );
                const decisions = items.map((item) => {
                    if (item.title === "ELECTORAL") {
                        return { nodeId: item.nodeId, action: "merge_previous" };
                    }
                    if (item.title.startsWith("Una ley especial")) {
                        return { nodeId: item.nodeId, action: "body" };
                    }
                    if (item.title === "Detalle") {
                        return { nodeId: item.nodeId, action: "heading", level: 3 };
                    }
                    return {
                        nodeId: item.nodeId,
                        action: "heading",
                        level: item.title === "Libro" ? 1 : 2,
                    };
                });
                return JSON.stringify({ decisions });
            }
            if (system.includes("catalog cards")) {
                return JSON.stringify({
                    name: "Libro de prueba",
                    summary: "Resumen de prueba del documento.",
                    keywords: ["prueba", "documento"],
                    language: "spa",
                });
            }
            return JSON.stringify({});
        });
    });

    afterAll(() => {
        mock.stop();
    });

    test("re-levels, merges split titles and demotes false headings while preserving content", async () => {
        mode = "ok";
        const original = parseSectionTree(documentMarkdown, { fallbackTitle: "Libro" });
        const before = nonWhitespace(original);

        const result = await reviewDocumentTree(original, mock.llm, { fallbackTitle: "Libro" });
        expect(result.reviewed).toBe(true);
        expect(result.reason).toBeUndefined();
        expect(nonWhitespace(result.sections)).toBe(before);

        expect(result.sections.map((n) => n.title)).toEqual(["Libro"]);
        const book = result.sections[0]!;
        expect(book.structure).toBe("h1");
        expect(book.children).toHaveLength(1);
        const body = book.children[0]!;
        expect(body.title).toBe("EL CUERPO ELECTORAL");
        expect(body.structure).toBe("h2");
        expect(body.text).toContain("texto electoral");
        expect(body.text).toContain("Una ley especial regulará esta materia.");
        expect(body.text).toContain("más cuerpo");
        expect(findNode(result.sections, "Una ley especial regulará esta materia.")).toBeUndefined();
        expect(body.children).toHaveLength(1);
        expect(body.children[0]?.title).toBe("Detalle");
        expect(body.children[0]?.structure).toBe("h3");
        // Reviewed trees use temporary ids; chunkSectionTree assigns stable ids later.
        expect(book.nodeId).toBe("n0001");
        expect(body.nodeId).toBe("n0002");
    });

    test("falls back to the original tree when the LLM returns no usable decisions", async () => {
        mode = "empty";
        const original = parseSectionTree(documentMarkdown, { fallbackTitle: "Libro" });
        const result = await reviewDocumentTree(original, mock.llm, { fallbackTitle: "Libro" });
        expect(result.reviewed).toBe(false);
        expect(result.reason).toContain("no usable decisions");
        expect(result.sections).toBe(original);
    });

    test("falls back to the original tree when the LLM request fails", async () => {
        mode = "error";
        const original = parseSectionTree(documentMarkdown, { fallbackTitle: "Libro" });
        const result = await reviewDocumentTree(original, mock.llm, { fallbackTitle: "Libro" });
        expect(result.reviewed).toBe(false);
        expect(result.reason).toMatch(/^LLM review failed/);
        expect(result.sections).toBe(original);
    });

    test("card generation normalizes 3-letter language codes to ISO 639-1", async () => {
        const sections = parseSectionTree(documentMarkdown, { fallbackTitle: "Libro" });
        const card = await generateDocumentCard(
            {
                originalName: "libro.pdf",
                fallbackTitle: "Libro",
                markdown: documentMarkdown,
                sections,
            },
            mock.llm,
        );
        expect(card.language).toBe("es");
        expect(card.name).toBe("Libro de prueba");
        expect(card.keywords).toEqual(["prueba", "documento"]);
    });
});
