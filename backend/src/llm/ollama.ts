/** Local model with Ollama. It is free and the data stays on the computer. */
import { z } from "zod";
import type { LLMClient, LLMResult } from "../contracts/types.js";
import { postJson } from "./http.js";

const responseSchema = z.object({
  response: z.string(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
});
const errorSchema = z.object({ error: z.string() });

interface OllamaOptions {
  baseUrl: string;
  model: string;
}

export class OllamaClient implements LLMClient {
  private readonly url: string;

  constructor(private readonly options: OllamaOptions) {
    this.url = `${options.baseUrl.replace(/\/+$/, "")}/api/generate`;
  }

  async generate(prompt: string, signal?: AbortSignal): Promise<LLMResult> {
    const started = performance.now();
    const res = await this.post(
      {
        prompt,
        stream: false,
        think: false, // too slow with it, we only have 15 s
        options: { temperature: 0, seed: 42, num_predict: 512 },
      },
      signal,
    );
    const parsed = responseSchema.safeParse(res);
    if (!parsed.success) throw new Error("Unexpected answer from Ollama: the \"response\" field is missing");
    return {
      text: parsed.data.response.trim(),
      latencyMs: Math.round(performance.now() - started),
      inputTokens: parsed.data.prompt_eval_count ?? 0,
      outputTokens: parsed.data.eval_count ?? 0,
    };
  }

  /** Loads the model when the server starts, because the first call is slow and could reach the time limit. */
  async preload(): Promise<void> {
    await this.post({});
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const { model } = this.options;
    const res = await postJson({
      provider: "Ollama",
      url: this.url,
      body: { model, keep_alive: "30m", ...body },
      signal,
    });
    if (!res.ok) {
      const message = errorSchema.safeParse(res.json).data?.error ?? "unknown error";
      const hint = res.status === 404 ? ` (run: ollama pull ${model})` : "";
      throw new Error(`Ollama answered ${res.status}: ${message}${hint}`);
    }
    return res.json;
  }
}
