import { URL_BATCH } from "@jauntsh/shared";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export class Api {
  constructor(readonly url: string, readonly token: string, readonly fetcher: typeof fetch = fetch) {}

  async request<T>(path: string, body?: unknown, signal?: AbortSignal, method = body === undefined ? "GET" : "POST", keepalive = false): Promise<T> {
    const target = new URL(path, this.url);
    // Browser fetch expects the global object as its receiver.
    const response = await this.fetcher.call(globalThis, target, {
      method,
      keepalive,
      redirect: "error",
      headers: { authorization: "Bearer " + this.token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => undefined) as { error?: string } | undefined;
      throw new ApiError(response.status, detail?.error ?? (method + " " + target.pathname + ": " + response.status));
    }
    return response.status === 204 ? undefined as T : await response.json() as T;
  }

  urls(operation: "missing" | "urls", machineId: string, hashes: string[], signal?: AbortSignal, leaseId?: string, seq?: number) {
    if (hashes.length > URL_BATCH) throw new Error("Chunk URL batch is too large");
    return this.request<Record<string, string>>("/v1/chunks/" + operation, { machineId, hashes, leaseId, seq }, signal);
  }
}

export async function concurrent<T, R>(items: readonly T[], limit: number, apply: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const result = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(items.length, limit) }, async () => {
    try {
      while (!failed && next < items.length) {
        const index = next++;
        result[index] = await apply(items[index], index);
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  });
  const outcomes = await Promise.allSettled(workers);
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  return result;
}
