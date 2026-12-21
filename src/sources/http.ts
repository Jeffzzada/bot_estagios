export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function politeDelay(minMs = 350, maxMs = 900): Promise<void> {
  const min = Math.max(0, minMs);
  const max = Math.max(min, maxMs);
  const ms = Math.floor(min + Math.random() * (max - min + 1));
  if (ms > 0) {
    await sleep(ms);
  }
}

export async function fetchText(
  url: string,
  options?: { headers?: Record<string, string>; timeoutMs?: number },
): Promise<{ status: number; ok: boolean; text: string; finalUrl: string }> {
  const res = await fetch(url, {
    headers: {
      'user-agent': DEFAULT_USER_AGENT,
      accept: 'application/json, text/html, */*',
      'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
      ...options?.headers,
    },
    signal: AbortSignal.timeout(options?.timeoutMs ?? 12_000),
  });
  const text = await res.text();
  return {
    status: res.status,
    ok: res.ok,
    text,
    finalUrl: res.url,
  };
}

export async function fetchJson<T>(
  url: string,
  options?: { headers?: Record<string, string>; timeoutMs?: number },
): Promise<{ status: number; ok: boolean; data: T | null; rawText: string }> {
  const res = await fetchText(url, options);
  try {
    const data = res.text ? (JSON.parse(res.text) as T) : null;
    return { status: res.status, ok: res.ok, data, rawText: res.text };
  } catch {
    return { status: res.status, ok: res.ok, data: null, rawText: res.text };
  }
}
