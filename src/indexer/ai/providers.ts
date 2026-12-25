import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createMeta } from "@ai-sdk/meta";
import type { Clients, TextProvider } from "@/types/ai";

export function getProvider(
    client: Clients,
    baseUrl: string | undefined,
    apiKey: string | undefined,
    supportsStructuredOutputs = false,
): TextProvider {
    const options = {
        ...(baseUrl && { baseURL: baseUrl }),
        ...(apiKey && { apiKey }),
    };

    switch (client) {
        case 'Anthropic':
            return createAnthropic(options);

        case 'Google':
            return createGoogle(options);

        case 'Meta':
            return createMeta(options);

        case 'OpenAI':
            return createOpenAI(options);

        case 'OpenAICompatible':
            if (!baseUrl || !apiKey) {
                throw new Error('baseUrl and apiKey is required for OpenAICompatible');
            }
            return createOpenAICompatible({
                baseURL: baseUrl,
                apiKey: apiKey,
                name: "openai-compatible",
                ...(supportsStructuredOutputs ? { supportsStructuredOutputs: true } : {}),
            });

        default:
            throw new Error(`Unsupported client: ${client}`);
    }
}