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
