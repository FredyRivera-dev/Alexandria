import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import type {
    QueuedDocumentFailure,
    QueuedDocumentMeta,
    ResolvedQueuedDocument,
    StagedDocument,
} from "@/types/indexer";
import { expandHome } from "@/utils/path";

export const DOCS_JOB_URI_PREFIX = "docsJob/";

const META_FILENAME = "meta.json";
const FAILURE_FILENAME = "failed.json";
const TMP_DIRNAME = ".tmp";
const SAFE_JOB_KEY = /^[A-Za-z0-9._-]+$/;
const SAFE_SOURCE_FILE = /^source\.[a-z0-9]{1,10}$/;

export class DocsJobError extends Error {
    readonly code: "invalidSourceUri" | "missingSource" | "invalidMeta";

    constructor(code: DocsJobError["code"], message: string) {
        super(message);
        this.name = "DocsJobError";
        this.code = code;
    }
}

/** Resolves the local queue directory (default: ~/.local/share/alexandria/docsJob). */
export function resolveDocsJobDir(env: Record<string, string | undefined> = process.env): string {
    const override = env.DOCS_JOB_DIR?.trim();
    if (override) {
        return resolve(expandHome(override));
    }
    const dataHome = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
    return resolve(dataHome, "alexandria", "docsJob");
}

function safeOriginalName(originalName: string): string {
    const base = basename(originalName.replace(/\\/g, "/")).replace(/\u0000/g, "").trim();
    return (base || "document").slice(0, 255);
}

function safeExtension(originalName: string): string {
    const ext = extname(originalName).toLowerCase();
    return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ".bin";
}

function sourceFilenameFor(originalName: string): string {
    return `source${safeExtension(originalName)}`;
}

function sourceUriFor(jobKey: string, sourceFilename: string): string {
    return `${DOCS_JOB_URI_PREFIX}${jobKey}/${sourceFilename}`;
}

export function parseSourceUri(sourceUri: string): { jobKey: string; sourceFilename: string } {
    if (!sourceUri.startsWith(DOCS_JOB_URI_PREFIX)) {
        throw new DocsJobError("invalidSourceUri", `Unsupported source URI: ${sourceUri}`);
    }
    const rest = sourceUri.slice(DOCS_JOB_URI_PREFIX.length);
    const parts = rest.split("/");
    if (parts.length !== 2) {
        throw new DocsJobError("invalidSourceUri", `Invalid source URI: ${sourceUri}`);
    }
    const [jobKey, sourceFilename] = parts as [string, string];
    if (!SAFE_JOB_KEY.test(jobKey) || jobKey === "." || jobKey === "..") {
        throw new DocsJobError("invalidSourceUri", `Invalid job key in source URI: ${sourceUri}`);
    }
    if (!SAFE_SOURCE_FILE.test(sourceFilename)) {
        throw new DocsJobError("invalidSourceUri", `Invalid source file in source URI: ${sourceUri}`);
    }
    return { jobKey, sourceFilename };
}

/**
 * Writes the original bytes and metadata into docsJob atomically:
 * everything is written under .tmp and then renamed into place.
 */
export async function stageDocument(input: {
    data: Uint8Array;
    originalName: string;
    docId: string;
    collectionId: string;
    baseDir?: string;
}): Promise<StagedDocument> {
    const root = resolve(input.baseDir ?? resolveDocsJobDir());
    const jobKey = randomUUID();
    const originalName = safeOriginalName(input.originalName);
    const sourceFilename = sourceFilenameFor(originalName);
    const meta: QueuedDocumentMeta = {
        docId: input.docId,
        collectionId: input.collectionId,
        originalName,
        sha256: createHash("sha256").update(input.data).digest("hex"),
        size: input.data.byteLength,
        enqueuedAt: new Date().toISOString(),
    };
    const tmpDir = join(root, TMP_DIRNAME, jobKey);
    const finalDir = join(root, jobKey);

    try {
        await mkdir(tmpDir, { recursive: true });
        await writeFile(join(tmpDir, sourceFilename), input.data);
        await writeFile(join(tmpDir, META_FILENAME), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
        await rename(tmpDir, finalDir);
    } catch (error) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        throw error;
    }

    return {
        jobKey,
        sourceUri: sourceUriFor(jobKey, sourceFilename),
        directory: finalDir,
        meta,
    };
}

export async function resolveQueuedDocument(
    sourceUri: string,
    baseDir: string = resolveDocsJobDir(),
): Promise<ResolvedQueuedDocument> {
    const { jobKey, sourceFilename } = parseSourceUri(sourceUri);
    const root = resolve(baseDir);
    const directory = resolve(root, jobKey);
    const sourcePath = resolve(directory, sourceFilename);
    if (!directory.startsWith(`${root}${sep}`) || !sourcePath.startsWith(`${directory}${sep}`)) {
        throw new DocsJobError("invalidSourceUri", `Source URI escapes the queue directory: ${sourceUri}`);
    }

    let metaRaw: string;
    try {
        metaRaw = await readFile(join(directory, META_FILENAME), "utf8");
    } catch {
        throw new DocsJobError("missingSource", `Queued document metadata not found for ${sourceUri}`);
    }

    let meta: QueuedDocumentMeta;
    try {
        const parsed = JSON.parse(metaRaw) as Partial<QueuedDocumentMeta>;
        if (
            typeof parsed.docId !== "string" ||
            typeof parsed.collectionId !== "string" ||
            typeof parsed.originalName !== "string" ||
            typeof parsed.sha256 !== "string" ||
            typeof parsed.size !== "number"
        ) {
            throw new Error("missing fields");
        }
        meta = {
            docId: parsed.docId,
            collectionId: parsed.collectionId,
            originalName: parsed.originalName,
            sha256: parsed.sha256,
            size: parsed.size,
            enqueuedAt: typeof parsed.enqueuedAt === "string" ? parsed.enqueuedAt : "",
        };
    } catch {
        throw new DocsJobError("invalidMeta", `Invalid metadata for queued document ${sourceUri}`);
    }

    try {
        const info = await stat(sourcePath);
        if (!info.isFile()) {
            throw new Error("not a file");
        }
    } catch {
        throw new DocsJobError("missingSource", `Queued document file not found for ${sourceUri}`);
    }

    return { jobKey, directory, sourcePath, meta };
}

export async function markQueuedDocumentFailed(
    sourceUri: string,
    failure: QueuedDocumentFailure,
    baseDir: string = resolveDocsJobDir(),
): Promise<boolean> {
    let jobKey: string;
    try {
        ({ jobKey } = parseSourceUri(sourceUri));
    } catch {
        return false;
    }
    const directory = join(resolve(baseDir), jobKey);
    try {
        const info = await stat(directory);
        if (!info.isDirectory()) {
            return false;
        }
        const payload: QueuedDocumentFailure = {
            ...failure,
            failedAt: failure.failedAt ?? new Date().toISOString(),
        };
        await writeFile(join(directory, FAILURE_FILENAME), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
        return true;
    } catch {
        return false;
    }
}

export async function clearQueuedDocumentFailure(
    sourceUri: string,
    baseDir: string = resolveDocsJobDir(),
): Promise<void> {
    let jobKey: string;
    try {
        ({ jobKey } = parseSourceUri(sourceUri));
    } catch {
        return;
    }
    await rm(join(resolve(baseDir), jobKey, FAILURE_FILENAME), { force: true });
}

export async function removeQueuedDocument(jobKey: string, baseDir: string = resolveDocsJobDir()): Promise<void> {
    if (!SAFE_JOB_KEY.test(jobKey) || jobKey === "." || jobKey === "..") {
        return;
    }
    await rm(join(resolve(baseDir), jobKey), { recursive: true, force: true });
}

/**
 * Removes queued document folders that no active job references
 * (for example, a crash between staging the file and inserting the job row).
 * Folders newer than `minAgeMs` are left alone so an upload in flight is not touched.
 */
export async function cleanupOrphanedQueuedDocuments(
    activeSourceUris: ReadonlySet<string>,
    baseDir: string = resolveDocsJobDir(),
    minAgeMs: number = 60 * 60 * 1000,
): Promise<number> {
    const root = resolve(baseDir);
    let entries: string[];
    try {
        entries = await readdir(root);
    } catch {
        return 0;
    }
    const activeKeys = new Set<string>();
    for (const uri of activeSourceUris) {
        try {
            activeKeys.add(parseSourceUri(uri).jobKey);
        } catch {
            // Ignore malformed or foreign URIs.
        }
    }
    const cutoff = Date.now() - minAgeMs;
    let removed = 0;
    for (const entry of entries) {
        if (entry === TMP_DIRNAME || !SAFE_JOB_KEY.test(entry) || entry === "." || entry === "..") {
            continue;
        }
        if (activeKeys.has(entry)) {
            continue;
        }
        const entryPath = join(root, entry);
        try {
            const info = await stat(entryPath);
            if (info.isDirectory() && info.mtimeMs <= cutoff) {
                await rm(entryPath, { recursive: true, force: true });
                removed++;
            }
        } catch {
            // Ignore entries that disappeared while cleaning up.
        }
    }
    return removed;
}

/** Removes abandoned staging directories older than `maxAgeMs`. */
export async function cleanupStaleTmp(
    baseDir: string = resolveDocsJobDir(),
    maxAgeMs: number = 24 * 60 * 60 * 1000,
): Promise<number> {
    const tmpRoot = join(resolve(baseDir), TMP_DIRNAME);
    let entries: string[];
    try {
        entries = await readdir(tmpRoot);
    } catch {
        return 0;
    }
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const entry of entries) {
        if (!SAFE_JOB_KEY.test(entry)) {
            continue;
        }
        const entryPath = join(tmpRoot, entry);
        try {
            const info = await stat(entryPath);
            if (info.mtimeMs <= cutoff) {
                await rm(entryPath, { recursive: true, force: true });
                removed++;
            }
        } catch {
            // Ignore entries that disappeared while cleaning up.
        }
    }
    return removed;
}
