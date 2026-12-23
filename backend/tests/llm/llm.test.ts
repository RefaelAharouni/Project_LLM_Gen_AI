import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createLLMClient } from "../../src/llm/index.js";
import { GeminiClient } from "../../src/llm/gemini.js";
import { OllamaClient } from "../../src/llm/ollama.js";

interface Received {
  url: string;
  headers: IncomingHttpHeaders;
  body: any;
}

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

/** Small local server that replaces Ollama or Gemini. With reply = null it never answers. */
async function startServer(reply: { status?: number; json: unknown } | null) {
  const received: Received[] = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      received.push({ url: req.url ?? "", headers: req.headers, body: JSON.parse(raw) });
      if (!reply) return;
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

describe("OllamaClient", () => {
  it("sends the prompt with fixed settings and gives the text and the tokens", async () => {
    const { baseUrl, received } = await startServer({
      json: { response: "  Hello, your balance is €10.\n", prompt_eval_count: 42, eval_count: 11 },
    });
    const res = await new OllamaClient({ baseUrl, model: "qwen3:8b" }).generate("My balance?");

    expect(res).toMatchObject({ text: "Hello, your balance is €10.", inputTokens: 42, outputTokens: 11 });
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
    expect(received[0]?.url).toBe("/api/generate");
    expect(received[0]?.body).toMatchObject({
      model: "qwen3:8b",
      prompt: "My balance?",
      stream: false,
      think: false,
      options: { temperature: 0, seed: 42 },
    });
  });

  it("missing model → the error gives the command to run", async () => {
    const { baseUrl } = await startServer({ status: 404, json: { error: "model 'x' not found" } });
    await expect(new OllamaClient({ baseUrl, model: "x" }).generate("a")).rejects.toThrow(/model 'x' not found.*ollama pull x/);
  });

  it("server is off → clear error", async () => {
    await expect(new OllamaClient({ baseUrl: "http://127.0.0.1:1", model: "x" }).generate("a")).rejects.toThrow(/Cannot reach Ollama/);
  });

  it("unexpected answer → error, we do not invent a text", async () => {
    const { baseUrl } = await startServer({ json: { foo: 1 } });
    await expect(new OllamaClient({ baseUrl, model: "x" }).generate("a")).rejects.toThrow(/Unexpected answer from Ollama/);
  });

  it("stops when the workflow cancels the call", async () => {
    const { baseUrl } = await startServer(null);
    const controller = new AbortController();
    const call = new OllamaClient({ baseUrl, model: "x" }).generate("a", controller.signal);
    controller.abort(new Error("time limit reached"));
    await expect(call).rejects.toThrow("time limit reached");
  });
});

describe("GeminiClient", () => {
  const ok = {
    candidates: [{ content: { parts: [{ text: "Hello " }, { text: "there." }] } }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 5, thoughtsTokenCount: 3 },
  };

  it("sends the key in the header, never in the URL", async () => {
    const { baseUrl, received } = await startServer({ json: ok });
    const res = await new GeminiClient({ baseUrl, model: "gemini-test", apiKey: "fake-key" }).generate("Hi");

    expect(res).toMatchObject({ text: "Hello there.", inputTokens: 7, outputTokens: 8 });
    expect(received[0]?.url).toBe("/v1beta/models/gemini-test:generateContent");
    expect(received[0]?.headers["x-goog-api-key"]).toBe("fake-key");
    expect(received[0]?.body.contents[0].parts[0].text).toBe("Hi");
  });

  it("HTTP error → message of the provider, without the key", async () => {
    const { baseUrl } = await startServer({ status: 429, json: { error: { message: "quota exceeded" } } });
    const err = await new GeminiClient({ baseUrl, model: "m", apiKey: "fake-key" }).generate("a").catch((e: Error) => e);
    expect(String(err)).toMatch(/429.*quota exceeded/);
    expect(String(err)).not.toContain("fake-key");
  });

  it("blocked answer (no text) → error", async () => {
    const { baseUrl } = await startServer({ json: { promptFeedback: { blockReason: "SAFETY" } } });
    await expect(new GeminiClient({ baseUrl, model: "m", apiKey: "k" }).generate("a")).rejects.toThrow(/SAFETY/);
  });
});

describe("createLLMClient", () => {
  it("mock: works without a model or a network, always the same answer", async () => {
    const llm = createLLMClient("mock", {});
    const [a, b] = [await llm.generate("x"), await llm.generate("y")];
    expect(a.text).toMatch(/fake answer/);
    expect(a.text).toBe(b.text);
  });

  it("ollama: reads the URL and the model in the environment and loads the model", async () => {
    const { baseUrl, received } = await startServer({ json: { response: "ok" } });
    await createLLMClient("ollama", { OLLAMA_BASE_URL: `${baseUrl}/`, OLLAMA_MODEL: "gemma3:12b" }).generate("Hi");
    // The first call loads the model (no prompt), the second one is the real call.
    await expect.poll(() => received.map((r) => r.body.prompt).sort()).toEqual(["Hi", undefined]);
    expect(received.every((r) => r.body.model === "gemma3:12b")).toBe(true);
  });

  it("gemini without a key → refused at startup", () => {
    expect(() => createLLMClient("gemini", {})).toThrow(/GEMINI_API_KEY/);
  });

  it("unknown provider → refused at startup", () => {
    expect(() => createLLMClient("gpt", {})).toThrow(/mock, ollama, gemini/);
  });
});
