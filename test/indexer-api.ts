// Simple HTTP calls to the Alexandria indexer API.
// Example:
//   await createCollection("docs", "Docs");
//   const { job } = await uploadDocument("docs", "/path/to/document.pdf");
//   const finished = await waitForJob(job.id);
//   console.log(await getCollection("docs"));
import { basename } from "node:path";

const API_URL = process.env.INDEXER_URL ?? "http://localhost:3001";

type Job = { id: number; status: string; error: string | null };

export async function createCollection(id: string, name: string, description?: string) {
    const response = await fetch(`${API_URL}/collections`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, name, description }),
    });
    return response.json();
}

export async function listCollections() {
    const response = await fetch(`${API_URL}/collections`);
    return response.json();
}

export async function getCollection(id: string) {
    const response = await fetch(`${API_URL}/collections/${id}`);
    return response.json();
}

export async function deleteCollection(id: string) {
    const response = await fetch(`${API_URL}/collections/${id}`, { method: "DELETE" });
    return response.status;
}

export async function uploadDocument(collectionId: string, filePath: string, docId?: string) {
    const form = new FormData();
    form.set("collectionId", collectionId);
    form.set("file", Bun.file(filePath), basename(filePath));
    if (docId) {
        form.set("docId", docId);
    }
    const response = await fetch(`${API_URL}/jobs`, { method: "POST", body: form });
    return (await response.json()) as { job: Job };
}

export async function getJob(id: number) {
    const response = await fetch(`${API_URL}/jobs/${id}`);
    return (await response.json()) as { job: Job };
}

export async function waitForJob(id: number) {
    while (true) {
        const { job } = await getJob(id);
        if (job.status === "done" || job.status === "failed") {
            return job;
        }
        await Bun.sleep(500);
    }
}

if (import.meta.main) {
    // /path/to/document.pdf
    const filePath = "/home/fredy/Descargas/constitucion_de_la_republica_del_salvador_1983.pdf"; 
    const collectionId = `example-${Date.now().toString(36)}`;

    console.log("collection:", await createCollection(collectionId, "Example Collection"));

    const { job } = await uploadDocument(collectionId, filePath);
    console.log("job:", job.id, job.status);

    const finished = await waitForJob(job.id);
    console.log("job finished:", finished.status, finished.error ?? "");

    console.log("collection details:", JSON.stringify(await getCollection(collectionId), null, 2));
}
