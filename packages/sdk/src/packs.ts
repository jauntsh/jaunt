import { CHUNK_SIZE, MAX_PACK_BYTES, URL_BATCH } from "@jauntsh/shared";
import type { Manifest, PackLocation } from "@jauntsh/shared";
import { ChunkCodec, digest } from "./codec.js";
import { concurrent } from "./transport.js";
import type { Api } from "./transport.js";

type ChunkSource = [hash: string, bytes: Uint8Array];
type Consumer = { hash: string; size: number; put: (data: Uint8Array) => void };
export type CheckpointSource = Pick<Api, "fetcher" | "urls">;
const maxChunkPayload = CHUNK_SIZE + 4096;

class ObjectDownloadError extends Error {
  constructor(readonly status: number) { super("Checkpoint download failed: " + status); }
}

async function readObject(api: CheckpointSource, url: string, maxLength: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const response = await api.fetcher.call(globalThis, url, { signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new ObjectDownloadError(response.status);
  }
  if (Number(response.headers.get("content-length")) > maxLength) throw new Error("Checkpoint object exceeds its size limit");
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maxLength) throw new Error("Checkpoint object exceeds its size limit");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

export async function uploadPacks(options: {
  api: Api; codec: ChunkCodec; machineId: string; leaseId: string; signal: AbortSignal;
  sources: Map<string, Uint8Array>; previous?: Manifest; progress: (bytes: number) => void;
}) {
  const { api, codec, machineId, leaseId, signal, sources, previous, progress } = options;
  const index = new Map<string, PackLocation>();
  const remembered = new Map(previous?.packs?.map((location) => [location[0], location]));
  const missing: ChunkSource[] = [];
  let retainedBytes = 0;
  for (const [hash, source] of sources) {
    const location = remembered.get(hash);
    if (!location) {
      missing.push([hash, source]);
      continue;
    }
    index.set(hash, location);
    retainedBytes += location[3];
  }
  const retainedPacks = new Set([...index.values()].map(([, id]) => id));
  const sourcePackLimit = Math.max(16, 2 * Math.ceil(retainedBytes / MAX_PACK_BYTES) + 8);
  if (retainedPacks.size > sourcePackLimit) {
    missing.length = 0;
    for (const source of sources) missing.push(source);
    index.clear();
  }
  for (const hash of index.keys()) progress(sources.get(hash)!.length);

  let pack: Uint8Array<ArrayBuffer> | undefined;
  let used = 0;
  let uploadedBytes = 0;
  let uploadedObjects = 0;
  const entries: [hash: string, offset: number, length: number][] = [];
  const flush = async () => {
    if (!pack || !used) return;
    const payload = pack.subarray(0, used);
    const id = "p_" + await digest(payload);
    const urls = await api.urls("missing", machineId, [id], signal, leaseId);
    if (urls[id]) {
      const response = await api.fetcher.call(globalThis, urls[id], {
        method: "PUT", body: payload, headers: { "if-none-match": "*" }, signal,
      });
      if (!response.ok && response.status !== 412) throw new Error("Checkpoint pack upload failed: " + response.status);
      if (response.ok) {
        uploadedBytes += used;
        uploadedObjects++;
      }
    }
    for (const [hash, offset, length] of entries) {
      index.set(hash, [hash, id, offset, length]);
      progress(sources.get(hash)!.length);
    }
    used = 0;
    entries.length = 0;
  };
  for (let offset = 0; offset < missing.length; offset += 16) {
    const encoded = await concurrent(missing.slice(offset, offset + 16), 8, async ([hash, bytes]) => {
      signal.throwIfAborted();
      return { hash, record: await codec.encode(hash, bytes) };
    });
    for (const { hash, record } of encoded) {
      if (used + record.length > MAX_PACK_BYTES) await flush();
      pack ??= new Uint8Array(MAX_PACK_BYTES);
      pack.set(record, used);
      entries.push([hash, used, record.length]);
      used += record.length;
    }
  }
  await flush();
  return { packs: [...index.values()], uploadedBytes, uploadedObjects };
}

export async function downloadObjects(options: {
  api: CheckpointSource; codec: ChunkCodec; manifest: Manifest; consumers: Consumer[]; signal?: AbortSignal;
}) {
  const { api, codec, manifest, consumers, signal } = options;
  const { machineId, seq } = manifest;
  const urls = (ids: string[]) => api.urls("urls", machineId, ids, signal, undefined, seq);
  const download = async (id: string, url: string | undefined, limit: number) => {
    if (!url) throw new Error("Missing checkpoint object URL");
    try { return await readObject(api, url, limit, signal); }
    catch (error) {
      signal?.throwIfAborted();
      const expired = error instanceof ObjectDownloadError && [401, 403].includes(error.status);
      if (!expired && !(error instanceof TypeError)) throw error;
      const refreshed = (await urls([id]))[id];
      if (!refreshed) throw error;
      return readObject(api, refreshed, limit, signal);
    }
  };
  const records = new Map<string, Consumer[]>();
  for (const consumer of consumers) {
    const present = records.get(consumer.hash);
    if (present) {
      if (present[0].size !== consumer.size) throw new Error("Inconsistent checkpoint chunk size");
      present.push(consumer);
    } else records.set(consumer.hash, [consumer]);
  }
  const fill = async (hash: string, bytes: Uint8Array<ArrayBuffer>) => {
    const selected = records.get(hash)!;
    const data = await codec.decode(hash, bytes, selected[0].size);
    for (const consumer of selected) consumer.put(data);
  };
  if (!manifest.packs) {
    const hashes = [...records.keys()];
    for (let offset = 0; offset < hashes.length; offset += URL_BATCH) {
      const batch = hashes.slice(offset, offset + URL_BATCH);
      const signed = await urls(batch);
      await concurrent(batch, 8, async (hash) => fill(hash, await download(hash, signed[hash], maxChunkPayload)));
    }
    return;
  }
  const packs = new Map<string, PackLocation[]>();
  const seen = new Set<string>();
  for (const location of manifest.packs) {
    const [hash, id, offset, length] = location;
    if (seen.has(hash) || !records.has(hash) || offset + length > MAX_PACK_BYTES) throw new Error("Invalid checkpoint pack index");
    seen.add(hash);
    const grouped = packs.get(id);
    if (grouped) grouped.push(location);
    else packs.set(id, [location]);
  }
  if (seen.size !== records.size) throw new Error("Checkpoint pack index is incomplete");
  const ids = [...packs.keys()];
  for (let offset = 0; offset < ids.length; offset += URL_BATCH) {
    const batch = ids.slice(offset, offset + URL_BATCH);
    const signed = await urls(batch);
    await concurrent(batch, 4, async (id) => {
      const bytes = await download(id, signed[id], MAX_PACK_BYTES);
      if ("p_" + await digest(bytes) !== id) throw new Error("Checkpoint pack failed integrity verification");
      for (const [hash, , from, length] of packs.get(id)!) {
        if (from + length > bytes.length) throw new Error("Checkpoint pack index is out of bounds");
        await fill(hash, bytes.subarray(from, from + length));
      }
    });
  }
}
