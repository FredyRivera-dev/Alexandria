import type { LanguageModel } from "ai";
import type { SectionNode } from "./docs";

export type Clients = "OpenAI" | "OpenAICompatible" | "Anthropic" | "Google" | "Meta";

export type LlmConfig = {
    client: Clients;
    model: string;
    baseUrl?: string;
    apiKey?: string;
    structuredOutputs?: boolean;
};

export type TextProvider = {
    languageModel: (modelId: string) => Exclude<LanguageModel, string>;
};

export type CardInput = {
    originalName: string;
    fallbackTitle: string;
    markdown: string;
    sections: SectionNode[];
};

export type SummaryOptions = {
    maxCharsPerBatch?: number;
    maxNodesPerBatch?: number;
    maxTextCharsPerNode?: number;
    concurrency?: number;
};

export type SummaryCandidate = {
    nodeId: string;
    title: string;
    text: string;
};

/** How the LLM review wants a heading candidate treated in the final tree. */
export type TreeReviewAction = "heading" | "merge_previous" | "body";

export type TreeReviewDecision = {
    nodeId: string;
    action: TreeReviewAction;
    /** Normalized heading level (1 = highest). Required for action "heading". */
    level?: number;
};

export type TreeReviewOptions = {
    fallbackTitle?: string;
    /** Maximum candidates sent in one classification request (larger outlines are split). */
    maxNodesPerBatch?: number;
    /** Maximum input characters for review/leveling prompts. */
    maxInputChars?: number;
    /** Maximum concurrent classification requests (leveling windows run sequentially). */
    concurrency?: number;
};

export type TreeReviewResult = {
    sections: SectionNode[];
    reviewed: boolean;
    reason?: string;
};
