/**
 * We choose the LLM with LLM_PROVIDER in .env:
 * - mock: fixed answer, useful to develop without a model
 * - ollama: local model, the one we use
 * - gemini: in the cloud, if the computer is too slow (needs GEMINI_API_KEY)
 */
import type { LLMClient } from "../contracts/types.js";
import { GeminiClient } from "./gemini.js";
import { OllamaClient } from "./ollama.js";

const mockClient: LLMClient = {
  async generate(prompt) {
    const text = "Bonjour, ceci est une réponse simulée : aucun modèle n'a été appelé (LLM_PROVIDER=mock).";
    return { text, latencyMs: 0, inputTokens: Math.ceil(prompt.length / 4), outputTokens: Math.ceil(text.length / 4) };
  },
};

export function createLLMClient(provider: string, env: NodeJS.ProcessEnv = process.env): LLMClient {
  switch (provider) {
    case "mock":
      return mockClient;
    case "ollama": {
      const client = new OllamaClient({
        baseUrl: env.OLLAMA_BASE_URL || "http://127.0.0.1:11434",
        model: env.OLLAMA_MODEL || "gemma3:12b",
      });
      client.preload().catch((err: Error) => console.warn(`⚠️  [LLM] ${err.message}`));
      return client;
    }
    case "gemini":
      if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY est vide : la renseigner dans .env pour LLM_PROVIDER=gemini");
      return new GeminiClient({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || "gemini-3.5-flash-lite" });
    default:
      throw new Error(`LLM_PROVIDER inconnu : « ${provider} » (valeurs possibles : mock, ollama, gemini)`);
  }
}
