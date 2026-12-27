import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { convertDocument } from "../src/indexer/convert";
import { parseSectionTreeFromBlocks } from "../src/indexer/structure";
import type { ConvertedBlock } from "../src/types/indexer";
import type { SectionNode } from "../src/types/docs";

const FIXTURES = join(import.meta.dir, "fixtures");

function convertFixture(name: string) {
    return convertDocument(join(FIXTURES, name), { originalName: name });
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

describe("convertDocument", () => {
    test("reads markdown and text directly", async () => {
        const md = await convertFixture("sample.md");
        expect(md.format).toBe("markdown");
        expect(md.origin).toBe("markdown");
        expect(md.blocks).toBeNull();
        expect(md.markdown).toContain("# Guía Markdown");

        const txt = await convertFixture("sample.txt");
        expect(txt.format).toBe("text");
        expect(txt.origin).toBe("markdown");
        expect(txt.blocks).toBeNull();
        expect(txt.markdown).toContain("Texto plano de prueba");
    });

    test("DOCX uses the native document model and preserves heading hierarchy + tables", async () => {
        const result = await convertFixture("sample.docx");
        expect(result.format).toBe("docx");
        expect(result.origin).toBe("document");
        expect(result.blocks).not.toBeNull();

        const headings = (result.blocks ?? []).filter((b) => b.kind === "heading");
        expect(headings.map((h) => (h.kind === "heading" ? `${h.level}:${h.text}` : ""))).toEqual([
            "1:Manual de Prueba",
            "2:Sección Uno",
            "2:Sección Dos",
        ]);
        expect(result.markdown).toContain("| Col A | Col B |");
        expect(result.markdown).toContain("| 1 | 2 |");

        const built = parseSectionTreeFromBlocks(result.blocks ?? [], { fallbackTitle: "sample" });
        expect(built.markdown).toBe(result.markdown);
        expect(built.sections.map((n) => [n.title, n.structure])).toEqual([["Manual de Prueba", "h1"]]);
        expect(built.sections[0]?.children.map((n) => n.structure)).toEqual(["h2", "h2"]);
        expect(built.sections[0]?.children[0]?.title).toBe("Sección Uno");
        expect(built.sections[0]?.children[0]?.text).toContain("| 1 | 2 |");
        expect(findNode(built.sections, "Sección Dos")?.text).toContain("Más contenido.");
    });

    test("PPTX, ODT and EPUB convert through toDocument with their headings", async () => {
        const pptx = await convertFixture("sample.pptx");
        expect(pptx.origin).toBe("document");
        expect(pptx.markdown).toContain("Presentación de Prueba");
        expect(pptx.markdown).toContain("Contenido de la segunda diapositiva.");
        const pptxBuilt = parseSectionTreeFromBlocks(pptx.blocks ?? [], { fallbackTitle: "slides" });
        expect(pptxBuilt.sections.map((n) => n.title)).toEqual(["Presentación de Prueba", "Segunda Diapositiva"]);

        const odt = await convertFixture("sample.odt");
        expect(odt.format).toBe("odt");
        expect(odt.origin).toBe("document");
        const odtBuilt = parseSectionTreeFromBlocks(odt.blocks ?? [], { fallbackTitle: "odt" });
        expect(odtBuilt.sections[0]?.title).toBe("Documento ODT");
        expect(findNode(odtBuilt.sections, "Apartado ODT")?.structure).toBe("h2");

        const epub = await convertFixture("sample.epub");
        expect(epub.format).toBe("epub");
        expect(epub.origin).toBe("document");
        expect(epub.markdown).toContain("Capítulo EPUB");
        expect(epub.markdown).toContain("Subsección EPUB");
        const epubBuilt = parseSectionTreeFromBlocks(epub.blocks ?? [], { fallbackTitle: "epub" });
        expect(findNode(epubBuilt.sections, "Subsección EPUB")?.structure).toBe("h2");
    });

    test("spreadsheets and CSV become table blocks in a document node", async () => {
        for (const name of ["sample.xlsx", "sample.csv"]) {
            const result = await convertFixture(name);
            expect(result.origin).toBe("document");
            expect(result.markdown).toContain("| Nombre |");
            expect(result.markdown).toContain("Ana");
            const built = parseSectionTreeFromBlocks(result.blocks ?? [], { fallbackTitle: name });
            expect(built.sections).toHaveLength(1);
            expect(built.sections[0]?.structure).toBe("document");
            expect(built.sections[0]?.text).toContain("| Nombre |");
        }
    });

    test("RTF converts through the document model and preserves text", async () => {
        const result = await convertFixture("sample.rtf");
        expect(result.format).toBe("rtf");
        expect(result.origin).toBe("document");
        expect(result.markdown).toContain("Título RTF");
        expect(result.markdown).toContain("Párrafo de prueba en RTF.");
        expect(result.markdown).toContain("Segunda sección");
    });

    test("PDF stays on the Markdown pipeline and reports pdf origin", async () => {
        const result = await convertFixture("sample.pdf");
        expect(result.format).toBe("pdf");
        expect(result.origin).toBe("pdf");
        expect(result.blocks).toBeNull();
        expect(result.ocr).toBe(false);
        expect(result.markdown).toContain("Titulo PDF de Prueba");
    });

    test("block-based parsing never treats literal heading lines inside paragraphs as headings", () => {
        const blocks: ConvertedBlock[] = [
            { kind: "content", markdown: "# esto es cuerpo literal\n\nmás texto" },
            { kind: "heading", level: 1, text: "Real" },
            { kind: "content", markdown: "cuerpo real" },
        ];
        const built = parseSectionTreeFromBlocks(blocks, { fallbackTitle: "doc" });
        const headings: string[] = [];
        const visit = (nodes: SectionNode[]) => {
            for (const node of nodes) {
                if (/^h[1-6]$/.test(node.structure)) {
                    headings.push(node.title);
                }
                visit(node.children);
            }
        };
        visit(built.sections);
        expect(headings).toEqual(["Real"]);
        expect(built.sections.some((n) => n.structure === "preamble")).toBe(true);
        expect(built.sections.some((n) => n.title.includes("cuerpo literal"))).toBe(false);
    });
});
