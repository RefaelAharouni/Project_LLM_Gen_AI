/** Sends JSON to the LLM. If the server does not answer, the error says which provider it is. */
export async function postJson(options: {
  provider: string;
  url: string;
  body: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal | undefined;
}): Promise<{ status: number; ok: boolean; json: unknown }> {
  const { provider, url, body, headers, signal } = options;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      ...(signal && { signal }),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON (an error page for example), the status is enough.
    }
    return { status: res.status, ok: res.ok, json };
  } catch (err) {
    if (signal?.aborted) throw signal.reason; // stopped by the workflow
    throw new Error(`${provider} injoignable (${new URL(url).origin}) : ${(err as Error).message}`);
  }
}
