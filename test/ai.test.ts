import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateDocumentCard, normalizeLanguage, reviewDocumentTree } from "../src/indexer/ai/gen";
import { parseSectionTree } from "../src/indexer/structure";
import type { SectionNode } from "../src/types/docs";
import { parseHeadingOutline, parsePromptJsonArray, startMockLlm } from "./helpers/mock-llm";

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
    let levelMode: "normal" | "reset-roots" | "nested-reset" = "normal";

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
                    return { nodeId: item.nodeId, action: "heading" };
                });
                return JSON.stringify({ decisions });
            }
            if (system.includes("assign logical heading levels")) {
                const items = parseHeadingOutline(user);
                const levels = items.map((item) => {
                    if (levelMode === "reset-roots") {
                        return { nodeId: item.nodeId, level: 1 };
                    }
                    if (levelMode === "nested-reset") {
                        if (item.title === "Libro") {
                            return { nodeId: item.nodeId, level: 1 };
                        }
                        if (item.title === "Capitulo A") {
                            return { nodeId: item.nodeId, level: 1 };
                        }
                        return { nodeId: item.nodeId, level: 2 };
                    }
                    if (item.title === "Detalle") {
                        return { nodeId: item.nodeId, level: 3 };
                    }
                    return {
                        nodeId: item.nodeId,
                        level: item.title === "Libro" || item.title === "Grande" ? 1 : 2,
                    };
                });
                return JSON.stringify({ levels });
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

    test("reviews outlines larger than 200 headings in multiple requests", async () => {
        mode = "ok";
        const md = [
            "# Grande",
            ...Array.from({ length: 230 }, (_, index) => `## Seccion ${index + 1}\n\ntexto ${index + 1}`),
        ].join("\n\n");
        const original = parseSectionTree(md, { fallbackTitle: "Grande" });
        const before = nonWhitespace(original);
        const requestsBefore = mock.requests.length;

        const result = await reviewDocumentTree(original, mock.llm, { fallbackTitle: "Grande" });
        expect(result.reviewed).toBe(true);
        expect(result.reason).toBeUndefined();
        const added = mock.requests.slice(requestsBefore);
        const systemText = (request: (typeof added)[number]) =>
            String(request.messages?.find((message) => message.role === "system")?.content ?? "");
        const classificationRequests = added.filter((request) =>
            systemText(request).includes("review the heading outline"),
        );
        const levelingRequests = added.filter((request) =>
            systemText(request).includes("assign logical heading levels"),
        );
        expect(classificationRequests.length).toBeGreaterThan(1);
        expect(levelingRequests).toHaveLength(1);
        expect(nonWhitespace(result.sections)).toBe(before);
        expect(result.sections[0]?.children).toHaveLength(230);
    });

    test("forces generic list continuations and label-style headings to body", async () => {
        mode = "ok";
        const md = [
            "# Libro",
            "",
            "## Pasos",
            "",
            "1) Uno",
            "",
            "2) Dos",
            "",
            "## Etiqueta falsa",
            "",
            "3) Tres",
            "",
            "## Otra etiqueta (4)",
            "",
            "4) Cuatro",
            "",
            "## Nota:",
            "",
            "5) Cinco",
        ].join("\n");
        const original = parseSectionTree(md, { fallbackTitle: "Libro" });
        const before = nonWhitespace(original);

        const result = await reviewDocumentTree(original, mock.llm, { fallbackTitle: "Libro" });
        expect(result.reviewed).toBe(true);
        expect(nonWhitespace(result.sections)).toBe(before);
        expect(result.sections.map((node) => node.title)).toEqual(["Libro"]);
        const book = result.sections[0]!;
        expect(book.children.map((node) => node.title)).toEqual(["Pasos"]);
        const pasos = book.children[0]!;
        expect(pasos.structure).toBe("h2");
        expect(pasos.text).toContain("Etiqueta falsa");
        expect(pasos.text).toContain("3) Tres");
        expect(pasos.text).toContain("Otra etiqueta (4)");
        expect(pasos.text).toContain("4) Cuatro");
        expect(pasos.text).toContain("Nota:");
        expect(pasos.text).toContain("5) Cinco");
    });

    test("normalizes reset roots under a matching document title", async () => {
        levelMode = "reset-roots";
        const md = ["# Libro", "intro", "", "## A", "texto a", "", "## B", "texto b"].join("\n");
        const original = parseSectionTree(md, { fallbackTitle: "Libro" });
        const result = await reviewDocumentTree(original, mock.llm, { fallbackTitle: "Libro" });
        levelMode = "normal";

        expect(result.reviewed).toBe(true);
        expect(result.sections.map((node) => node.title)).toEqual(["Libro"]);
        expect(result.sections[0]?.structure).toBe("h1");
        expect(result.sections[0]?.children.map((node) => node.title)).toEqual(["A", "B"]);
        expect(result.sections[0]?.children.every((node) => node.structure === "h2")).toBe(true);
    });

    test("preserves subtree depth when demoting an extra root", async () => {
        levelMode = "nested-reset";
        const md = [
            "# Libro",
            "intro",
            "",
            "## Capitulo A",
            "texto",
            "",
            "### Detalle",
            "detalle",
        ].join("\n");
        const original = parseSectionTree(md, { fallbackTitle: "Libro" });
        const result = await reviewDocumentTree(original, mock.llm, { fallbackTitle: "Libro" });
        levelMode = "normal";

        expect(result.reviewed).toBe(true);
        expect(result.sections[0]?.structure).toBe("h1");
        const chapter = result.sections[0]?.children[0];
        expect(chapter?.title).toBe("Capitulo A");
        expect(chapter?.structure).toBe("h2");
        expect(chapter?.children[0]?.title).toBe("Detalle");
        expect(chapter?.children[0]?.structure).toBe("h3");
    });

    test("carries the open hierarchy across sequential leveling windows", async () => {
        levelMode = "normal";
        const md = [
            "# Libro",
            "intro",
            ...Array.from(
                { length: 40 },
                (_, index) => `## Seccion ${String(index + 1).padStart(2, "0")}\n\ntexto ${index + 1}`,
            ),
        ].join("\n\n");
        const original = parseSectionTree(md, { fallbackTitle: "Libro" });
        const requestsBefore = mock.requests.length;
        const result = await reviewDocumentTree(original, mock.llm, {
            fallbackTitle: "Libro",
            maxNodesPerBatch: 8,
            maxInputChars: 2500,
        });
        const added = mock.requests.slice(requestsBefore);
        const systemText = (request: (typeof added)[number]) =>
            String(request.messages?.find((message) => message.role === "system")?.content ?? "");
        const userText = (request: (typeof added)[number]) =>
            String(request.messages?.find((message) => message.role === "user")?.content ?? "");
        const leveling = added.filter((request) =>
            systemText(request).includes("assign logical heading levels"),
        );
        expect(result.reviewed).toBe(true);
        expect(leveling.length).toBeGreaterThan(1);
        expect(userText(leveling[0]!)).not.toContain("Open hierarchy before this window");
        expect(userText(leveling[1]!)).toContain("Open hierarchy before this window");
        expect(result.sections[0]?.children).toHaveLength(40);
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
