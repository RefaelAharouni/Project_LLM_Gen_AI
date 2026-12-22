/** Backup in the cloud, for a computer that is too slow for the local model. */
import { z } from "zod";
import type { LLMClient, LLMResult } from "../contracts/types.js";
import { postJson } from "./http.js";

const responseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({ parts: z.array(z.object({ text: z.string().optional() })).optional() }).optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().optional(),
      candidatesTokenCount: z.number().optional(),
      thoughtsTokenCount: z.number().optional(),
    })
    .optional(),
});
const errorSchema = z.object({ error: z.object({ message: z.string() }) });

interface GeminiOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
}

export class GeminiClient implements LLMClient {
  constructor(private readonly options: GeminiOptions) {}

  async generate(prompt: string, signal?: AbortSignal): Promise<LLMResult> {
    const { apiKey, model, baseUrl = "https://generativelanguage.googleapis.com" } = this.options;
    const started = performance.now();
    const res = await postJson({
      provider: "Gemini",
      url: `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { "x-goog-api-key": apiKey },
      body: {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0, seed: 42, maxOutputTokens: 1024 },
      },
      signal,
    });
    if (!res.ok) {
      const message = errorSchema.safeParse(res.json).data?.error.message ?? "erreur inconnue";
      throw new Error(`Gemini a répondu ${res.status} : ${message}`);
    }
    const data = responseSchema.safeParse(res.json).data;
    const candidate = data?.candidates?.[0];
    const text = (candidate?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
    if (!text) {
      const why = data?.promptFeedback?.blockReason ?? candidate?.finishReason ?? "réponse vide";
      throw new Error(`Gemini n'a renvoyé aucun texte (${why})`);
    }
    const usage = data?.usageMetadata;
    return {
      text,
      latencyMs: Math.round(performance.now() - started),
      inputTokens: usage?.promptTokenCount ?? 0,
      outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
    };
  }
}
