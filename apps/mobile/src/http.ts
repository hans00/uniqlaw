// One JSON request to the server.
export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const TIMEOUT_MS = 20_000;

export async function request<T = Record<string, unknown>>(base: string, path: string, o: { token?: string; body?: unknown; method?: string; timeoutMs?: number } = {}): Promise<T> {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? TIMEOUT_MS);
  try {
    const r = await fetch(`${base}${path}`, { method, signal: ctl.signal, headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(method !== "GET" ? { "content-type": "application/json" } : {}) },
      ...(method !== "GET" ? { body: JSON.stringify(o.body ?? {}) } : {}) });
    const data = await r.json().catch(() => ({})) as Record<string, unknown>;
    if (!r.ok || data.ok === false) throw new ApiError(r.status, String(data.error ?? `HTTP ${r.status}`));
    return data as T;
  } finally { clearTimeout(timer); }
}
