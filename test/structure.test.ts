import { describe, expect, test } from "bun:test";
import type { TreeReviewDecision } from "../src/types/ai";
import type { SectionNode } from "../src/types/docs";
import {
    applyTreeReview,
    assessStructure,
    chunkSectionTree,
    flattenSections,
    parseSectionTree,
    splitTextIntoChunks,
} from "../src/indexer/structure";

function nonWhitespace(nodes: SectionNode[]): string {
    const parts: string[] = [];
    const visit = (list: SectionNode[]) => {
        for (const node of list) {
            parts.push(node.title);
            if (node.text) {
                parts.push(node.text);
            }
            visit(node.children);
        }
    };
    visit(nodes);
    return parts.join("").replace(/\s+/g, "");
}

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

describe("section tree parsing", () => {
    test("nests by heading level, captures preamble and ignores headings in code fences", () => {
        const md = [
            "Nota preliminar",
            "",
            "# Uno",
            "cuerpo uno",
            "",
            "```md",
            "# no es encabezado",
            "```",
            "",
            "## Subuno",
            "cuerpo subuno",
            "",
            "# Dos",
            "cuerpo dos",
        ].join("\n");
        const sections = parseSectionTree(md, { fallbackTitle: "Doc" });
        expect(sections.map((n) => n.structure)).toEqual(["preamble", "h1", "h1"]);
        expect(sections[0]?.text).toBe("Nota preliminar");
        const uno = sections[1]!;
        expect(uno.title).toBe("Uno");
        expect(uno.text).toContain("# no es encabezado");
        expect(uno.children).toHaveLength(1);
        expect(uno.children[0]?.title).toBe("Subuno");
        expect(sections[2]?.title).toBe("Dos");
    });

    test("document without headings becomes one document node", () => {
        const sections = parseSectionTree("Solo texto\n\nmás texto", { fallbackTitle: "Mi Documento" });
        expect(sections).toHaveLength(1);
        expect(sections[0]?.structure).toBe("document");
        expect(sections[0]?.title).toBe("Mi Documento");
        expect(sections[0]?.text).toContain("Solo texto");
    });

    test("decorative separator headings are ignored and keep body with the current section", () => {
        const md = [
            "# Doc",
            "## Primera",
            "cuerpo uno",
            "## ____________________________________________________________",
            "cuerpo dos",
            "## ----",
            "## 123",
            "## Segunda",
            "cuerpo tres",
        ].join("\n");
        const sections = parseSectionTree(md, { fallbackTitle: "Doc" });
        const doc = sections[0]!;
        expect(doc.title).toBe("Doc");
        expect(doc.children.map((node) => node.title)).toEqual(["Primera", "123", "Segunda"]);
        expect(doc.children[0]?.text).toContain("cuerpo uno");
        expect(doc.children[0]?.text).toContain("cuerpo dos");
        expect(doc.children[2]?.text).toBe("cuerpo tres");
        expect(flattenSections(sections).some((node) => !/[\p{L}\p{N}]/u.test(node.title))).toBe(false);
    });
});

describe("node size invariant and chunking", () => {
    test("large document without headings is split into bounded chunk nodes", () => {
        const paragraphs = Array.from(
            { length: 120 },
            (_, i) => `Párrafo ${i + 1}. ${"contenido de prueba ".repeat(12)}`,
        );
        const markdown = paragraphs.join("\n\n");
        const sections = parseSectionTree(markdown, { fallbackTitle: "Grande" });
        const chunked = chunkSectionTree(sections, { maxNodeChars: 800, markdown });
        const flat = flattenSections(chunked);
        expect(flat.length).toBeGreaterThan(2);
        expect(flat.every((n) => n.structure === "chunk")).toBe(true);
        expect(flat.every((n) => (n.text ?? "").length <= 800)).toBe(true);
        expect(flat.map((n) => n.title)).toEqual(
            Array.from({ length: flat.length }, (_, i) => `Grande (Part ${i + 1})`),
        );
        const joined = flat.map((n) => n.text ?? "").join("");
        expect(joined.replace(/\s+/g, "")).toBe(markdown.replace(/\s+/g, ""));
    });

    test("oversized section keeps children and moves its text into ordered chunk children", () => {
        const longBody = Array.from(
            { length: 40 },
            (_, i) => `Oración ${i + 1} con varias palabras para rellenar el cuerpo.`,
        ).join(" ");
        const markdown = `# Sección\n\n${longBody}\n\n## Hija\n\ncuerpo hija\n`;
        const sections = parseSectionTree(markdown, { fallbackTitle: "Doc" });
        const chunked = chunkSectionTree(sections, { maxNodeChars: 500, markdown });
        const section = chunked[0]!;
        expect(section.title).toBe("Sección");
        expect(section.text).toBeNull();
        const chunks = section.children.filter((c) => c.structure === "chunk");
        const daughters = section.children.filter((c) => c.structure === "h2");
        expect(chunks.length).toBeGreaterThan(1);
        expect(daughters).toHaveLength(1);
        expect(section.children.slice(0, chunks.length).every((c) => c.structure === "chunk")).toBe(true);
        expect(chunks.every((c) => (c.text ?? "").length <= 500)).toBe(true);
        expect(chunks.map((c) => c.title)).toEqual(chunks.map((_, i) => `Sección (Part ${i + 1})`));
        expect(chunks.map((c) => c.text ?? "").join(" ").replace(/\s+/g, "")).toBe(
            longBody.replace(/\s+/g, ""),
        );
    });

    test("default node size keeps ordinary long sections whole and only splits oversized ones", () => {
        const body = (paragraphs: number) =>
            Array.from(
                { length: paragraphs },
                (_, index) => `Párrafo ${index + 1}. ${"contenido de prueba ".repeat(4)}`,
            ).join("\n\n");

        const keepMarkdown = `# Normal\n\n${body(100)}\n`;
        const keep = chunkSectionTree(
            parseSectionTree(keepMarkdown, { fallbackTitle: "Doc" }),
            { markdown: keepMarkdown },
        );
        expect(keep).toHaveLength(1);
        expect(keep[0]?.children).toHaveLength(0);
        expect(keep[0]?.text?.length).toBeGreaterThan(9000);
        expect(keep[0]?.text?.length).toBeLessThanOrEqual(12000);

        const bigMarkdown = `# Enorme\n\n${body(180)}\n`;
        const big = chunkSectionTree(
            parseSectionTree(bigMarkdown, { fallbackTitle: "Doc" }),
            { markdown: bigMarkdown },
        );
        expect(big[0]?.text).toBeNull();
        const chunks = big[0]?.children ?? [];
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.every((node) => node.structure === "chunk")).toBe(true);
        expect(chunks.every((node) => (node.text?.length ?? 0) <= 12000)).toBe(true);
    });

    test("tables repeat their header and code fences stay closed when split", () => {
        const table = [
            "| Col A | Col B |",
            "| --- | --- |",
            ...Array.from({ length: 80 }, (_, i) => `| fila-${i} | valor-${i}-xxxxxxxx |`),
        ].join("\n");
        const tableChunks = splitTextIntoChunks(table, 400);
        expect(tableChunks.length).toBeGreaterThan(2);
        expect(tableChunks.every((c) => c.startsWith("| Col A | Col B |"))).toBe(true);
        expect(tableChunks.every((c) => c.length <= 400)).toBe(true);

        const code = `\`\`\`ts\n${Array.from({ length: 80 }, (_, i) => `const valor_${i} = "texto ${i}";`).join("\n")}\n\`\`\``;
        const codeChunks = splitTextIntoChunks(code, 350);
        expect(codeChunks.length).toBeGreaterThan(2);
        expect(codeChunks.every((c) => c.startsWith("```ts") && c.endsWith("```"))).toBe(true);
        expect(codeChunks.every((c) => c.length <= 350)).toBe(true);
    });

    test("stable node ids survive reindexing and unrelated insertions", () => {
        const mdA = "# Doc\n\n## A\n\ntexto a\n\n## B\n\ntexto b\n\n## A\n\nrepetido\n";
        const mdB = "# Doc\n\n## Nuevo\n\ntexto n\n\n## A\n\ntexto a\n\n## B\n\ntexto b\n\n## A\n\nrepetido\n";
        const a = flattenSections(chunkSectionTree(parseSectionTree(mdA, { fallbackTitle: "Doc" }), { markdown: mdA }));
        const b = flattenSections(chunkSectionTree(parseSectionTree(mdB, { fallbackTitle: "Doc" }), { markdown: mdB }));

        const idsByTitle = (nodes: typeof a) => {
            const map = new Map<string, string[]>();
            for (const node of nodes) {
                const ids = map.get(node.title) ?? [];
                ids.push(node.nodeId);
                map.set(node.title, ids);
            }
            return map;
        };
        const aIds = idsByTitle(a);
        const bIds = idsByTitle(b);
        expect(aIds.get("A")).toHaveLength(2);
        expect(new Set(aIds.get("A")).size).toBe(2);
        expect(bIds.get("A")).toEqual(aIds.get("A"));
        expect(bIds.get("B")).toEqual(aIds.get("B"));
    });
});

describe("structure assessment", () => {
    test("clean hierarchical document does not request review", () => {
        const md = "# Doc\n\ntexto\n\n## Uno\n\ncuerpo uno\n\n### Detalle\n\ncuerpo detalle\n\n## Dos\n\ncuerpo dos\n";
        const sections = parseSectionTree(md, { fallbackTitle: "Doc" });
        const assessment = assessStructure(sections, { origin: "document", format: "docx" });
        expect(assessment.needsReview).toBe(false);
        expect(assessment.reasons).toEqual([]);
    });

    test("flat heading distribution, suspicious headings and empty leaves trigger review", () => {
        const md = [
            "# Doc",
            "## Primera cosa.",
            "## Segunda cosa:",
            "## Tercera",
            "## Cuarta",
            "## Quinta",
            "## Sexta",
            "## Séptima",
        ].join("\n");
        const sections = parseSectionTree(md, { fallbackTitle: "Doc" });
        const assessment = assessStructure(sections, { origin: "document" });
        expect(assessment.needsReview).toBe(true);
        expect(assessment.reasons.some((r) => r.startsWith("flat-headings:"))).toBe(true);
        expect(assessment.reasons.some((r) => r.startsWith("suspicious-headings:"))).toBe(true);
        expect(assessment.reasons.some((r) => r.startsWith("heading-only-leaves:"))).toBe(true);
    });

    test("numbered list continuation across heading leaves triggers review", () => {
        const md = [
            "# Doc",
            "## Pasos",
            "1) Uno",
            "2) Dos",
            "## Etiqueta falsa",
            "3) Tres",
        ].join("\n\n");
        const sections = parseSectionTree(md, { fallbackTitle: "Doc" });
        const assessment = assessStructure(sections, { origin: "document" });
        expect(assessment.needsReview).toBe(true);
        expect(assessment.reasons.some((reason) => reason.startsWith("list-continuations:"))).toBe(
            true,
        );
    });

    test("PDF origin triggers review only when there are headings", () => {
        const withHeadings = parseSectionTree("# Uno\n\n## Dos\n\ntexto", { fallbackTitle: "Doc" });
        expect(assessStructure(withHeadings, { origin: "pdf" }).needsReview).toBe(true);
        expect(assessStructure(withHeadings, { origin: "pdf" }).reasons).toContain("pdf-origin");

        const noHeadings = parseSectionTree("Solo texto sin encabezados", { fallbackTitle: "Doc" });
        expect(assessStructure(noHeadings, { origin: "pdf" }).needsReview).toBe(false);
    });
});

describe("applyTreeReview", () => {
    test("re-levels headings, merges split titles and demotes false headings without losing content", () => {
        const md = [
            "# Libro",
            "intro",
            "## EL CUERPO",
            "## ELECTORAL",
            "texto electoral",
            "## Una ley especial regulará esta materia.",
            "más cuerpo",
            "### Detalle",
            "texto detalle",
        ].join("\n");
        const original = parseSectionTree(md, { fallbackTitle: "Libro" });
        const before = nonWhitespace(original);
        const byTitle = new Map<string, SectionNode>();
        const visit = (nodes: SectionNode[]) => {
            for (const node of nodes) {
                byTitle.set(node.title, node);
                visit(node.children);
            }
        };
        visit(original);

        const decisions: TreeReviewDecision[] = [
            { nodeId: byTitle.get("Libro")!.nodeId, action: "heading", level: 1 },
            { nodeId: byTitle.get("EL CUERPO")!.nodeId, action: "heading", level: 2 },
            { nodeId: byTitle.get("ELECTORAL")!.nodeId, action: "merge_previous" },
            { nodeId: byTitle.get("Una ley especial regulará esta materia.")!.nodeId, action: "body" },
            { nodeId: byTitle.get("Detalle")!.nodeId, action: "heading", level: 3 },
        ];
        const reviewed = applyTreeReview(original, decisions);
        expect(nonWhitespace(reviewed)).toBe(before);

        const book = reviewed[0]!;
        const body = book.children[0]!;
        expect(body.title).toBe("EL CUERPO ELECTORAL");
        expect(body.text).toContain("texto electoral");
        expect(body.text).toContain("Una ley especial regulará esta materia.");
        expect(body.text).toContain("más cuerpo");
        expect(body.children[0]?.title).toBe("Detalle");
        expect(body.children[0]?.structure).toBe("h3");
        expect(reviewed.some((n) => n.title === "Una ley especial regulará esta materia.")).toBe(false);
        // Temporary ids are refreshed sequentially after the edit.
        expect(book.nodeId).toBe("n0001");
    });
});
