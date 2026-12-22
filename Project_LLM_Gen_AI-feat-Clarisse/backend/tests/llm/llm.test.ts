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
  it("envoie le prompt en mode déterministe et renvoie texte et tokens", async () => {
    const { baseUrl, received } = await startServer({
      json: { response: "  Bonjour, votre solde est de 10 €.\n", prompt_eval_count: 42, eval_count: 11 },
    });
    const res = await new OllamaClient({ baseUrl, model: "qwen3:8b" }).generate("Mon solde ?");

    expect(res).toMatchObject({ text: "Bonjour, votre solde est de 10 €.", inputTokens: 42, outputTokens: 11 });
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
    expect(received[0]?.url).toBe("/api/generate");
    expect(received[0]?.body).toMatchObject({
      model: "qwen3:8b",
      prompt: "Mon solde ?",
      stream: false,
      think: false,
      options: { temperature: 0, seed: 42 },
    });
  });

  it("modèle absent → l'erreur indique la commande à lancer", async () => {
    const { baseUrl } = await startServer({ status: 404, json: { error: "model 'x' not found" } });
    await expect(new OllamaClient({ baseUrl, model: "x" }).generate("a")).rejects.toThrow(/model 'x' not found.*ollama pull x/);
  });

  it("serveur éteint → erreur claire", async () => {
    await expect(new OllamaClient({ baseUrl: "http://127.0.0.1:1", model: "x" }).generate("a")).rejects.toThrow(/Ollama injoignable/);
  });

  it("réponse inattendue → erreur, pas de texte inventé", async () => {
    const { baseUrl } = await startServer({ json: { foo: 1 } });
    await expect(new OllamaClient({ baseUrl, model: "x" }).generate("a")).rejects.toThrow(/Réponse Ollama inattendue/);
  });

  it("s'arrête quand le workflow annule l'appel", async () => {
    const { baseUrl } = await startServer(null);
    const controller = new AbortController();
    const call = new OllamaClient({ baseUrl, model: "x" }).generate("a", controller.signal);
    controller.abort(new Error("délai dépassé"));
    await expect(call).rejects.toThrow("délai dépassé");
  });
});

describe("GeminiClient", () => {
  const ok = {
    candidates: [{ content: { parts: [{ text: "Bonjour " }, { text: "à vous." }] } }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 5, thoughtsTokenCount: 3 },
  };

  it("envoie la clé dans l'en-tête, jamais dans l'URL", async () => {
    const { baseUrl, received } = await startServer({ json: ok });
    const res = await new GeminiClient({ baseUrl, model: "gemini-test", apiKey: "cle-factice" }).generate("Salut");

    expect(res).toMatchObject({ text: "Bonjour à vous.", inputTokens: 7, outputTokens: 8 });
    expect(received[0]?.url).toBe("/v1beta/models/gemini-test:generateContent");
    expect(received[0]?.headers["x-goog-api-key"]).toBe("cle-factice");
    expect(received[0]?.body.contents[0].parts[0].text).toBe("Salut");
  });

  it("erreur HTTP → message du fournisseur, sans la clé", async () => {
    const { baseUrl } = await startServer({ status: 429, json: { error: { message: "quota dépassé" } } });
    const err = await new GeminiClient({ baseUrl, model: "m", apiKey: "cle-factice" }).generate("a").catch((e: Error) => e);
    expect(String(err)).toMatch(/429.*quota dépassé/);
    expect(String(err)).not.toContain("cle-factice");
  });

  it("réponse bloquée (aucun texte) → erreur", async () => {
    const { baseUrl } = await startServer({ json: { promptFeedback: { blockReason: "SAFETY" } } });
    await expect(new GeminiClient({ baseUrl, model: "m", apiKey: "k" }).generate("a")).rejects.toThrow(/SAFETY/);
  });
});

describe("createLLMClient", () => {
  it("mock : fonctionne sans modèle ni réseau, toujours la même réponse", async () => {
    const llm = createLLMClient("mock", {});
    const [a, b] = [await llm.generate("x"), await llm.generate("y")];
    expect(a.text).toMatch(/réponse simulée/);
    expect(a.text).toBe(b.text);
  });

  it("ollama : lit l'URL et le modèle dans l'environnement et précharge le modèle", async () => {
    const { baseUrl, received } = await startServer({ json: { response: "ok" } });
    await createLLMClient("ollama", { OLLAMA_BASE_URL: `${baseUrl}/`, OLLAMA_MODEL: "gemma3:12b" }).generate("Salut");
    // The first call loads the model (no prompt), the second one is the real call.
    await expect.poll(() => received.map((r) => r.body.prompt).sort()).toEqual(["Salut", undefined]);
    expect(received.every((r) => r.body.model === "gemma3:12b")).toBe(true);
  });

  it("gemini sans clé → refus au démarrage", () => {
    expect(() => createLLMClient("gemini", {})).toThrow(/GEMINI_API_KEY/);
  });

  it("fournisseur inconnu → refus au démarrage", () => {
    expect(() => createLLMClient("gpt", {})).toThrow(/mock, ollama, gemini/);
  });
});
