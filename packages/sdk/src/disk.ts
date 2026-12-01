import { BASE_RANGE, BLOCK_SIZE, CHUNK_SIZE } from "@jauntsh/shared";
import type { DiskBaseRef, DiskManifest, HttpBaseRef } from "@jauntsh/shared";
import { BaseDisk, CowDisk, SparseBase, bundledBoot, loadKernelModule, readKwsparse } from "unkernel";
import type { DiskBase, OverlayStore } from "unkernel";
import { createBLAKE3 } from "hash-wasm";
import { digest } from "./codec.js";

type Fetch = typeof globalThis.fetch;
const blocksPerChunk = CHUNK_SIZE / BLOCK_SIZE;
type OverlayChunk = { index: number; mask: number; bytes: Uint8Array };
let defaultKernel: Promise<WebAssembly.Module> | undefined;

async function loadDefaultKernel() {
  let url: URL;
  try { url = new URL(import.meta.resolve("unkernel/unkernel.wasm")); }
  catch { throw new Error("Provide your compiled unkernel module for the bundled disk"); }
  if (url.protocol !== "file:") return loadKernelModule(url);
  const moduleName = "node:fs/promises";
  const { readFile } = await import(moduleName) as typeof import("node:fs/promises");
  return loadKernelModule(new Uint8Array(await readFile(url)));
}

async function loadAsset(ref: HttpBaseRef, fetcher: Fetch, signal?: AbortSignal): Promise<Uint8Array> {
  const response = await fetcher.call(globalThis, ref.url, { signal });
  if (!response.ok) throw new Error("Cannot fetch base image: " + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== ref.bytes || await digest(bytes) !== ref.blake3) throw new Error("Base image digest or size mismatch");
  return bytes;
}

function rawBase(bytes: Uint8Array, identity: string): DiskBase {
  return { size: bytes.length, identity, read: (offset, length) => bytes.subarray(offset, offset + length) };
}

export async function fetchDistroImage(ref: HttpBaseRef, fetcher: Fetch = fetch, signal?: AbortSignal) {
  return new BaseDisk(await openBase(ref, fetcher, signal));
}

export async function describeImage(url: string, fetcher: Fetch = fetch, signal?: AbortSignal): Promise<HttpBaseRef> {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("Provide an HTTP(S) base image URL");
  const response = await fetcher.call(globalThis, url, { signal });
  if (!response.ok || !response.body) throw new Error("Cannot fetch base image: " + response.status);
  const hash = await createBLAKE3();
  const pages: string[] = [];
  const page = new Uint8Array(BASE_RANGE);
  let bytes = 0;
  let filled = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 8 * 2 ** 30) throw new Error("Base image exceeds 8 GiB");
      hash.update(value);
      for (let offset = 0; offset < value.length;) {
        const length = Math.min(value.length - offset, page.length - filled);
        page.set(value.subarray(offset, offset + length), filled);
        filled += length;
        offset += length;
        if (filled === page.length) { pages.push(await digest(page)); filled = 0; }
      }
    }
  } finally { await reader.cancel().catch(() => undefined); }
  if (filled) pages.push(await digest(page.subarray(0, filled)));
  if (!bytes || bytes % 512 !== 0) throw new Error("Invalid base image size");
  return { kind: "http", url, bytes, blake3: hash.digest("hex"), pages };
}

async function openBase(ref: HttpBaseRef, fetcher: Fetch, signal?: AbortSignal): Promise<DiskBase> {
  const identity = "jaunt:" + ref.blake3;
  const pages = ref.pages;
  if (!pages) return rawBase(await loadAsset(ref, fetcher, signal), identity);
  const cache = new Map<number, Promise<Uint8Array>>();
  function load(index: number) {
    const cached = cache.get(index);
    if (cached) {
      cache.delete(index);
      cache.set(index, cached);
      return cached;
    }
    const start = index * BASE_RANGE;
    const end = Math.min(start + BASE_RANGE, ref.bytes) - 1;
    const promise = (async () => {
      const response = await fetcher.call(globalThis, ref.url, {
        headers: { range: "bytes=" + start + "-" + end }, signal: AbortSignal.timeout(20_000),
      });
      if (response.status !== 206) throw new Error("Base image server did not honor its range request");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== end - start + 1 || await digest(bytes) !== pages![index]) throw new Error("Base image range failed integrity verification");
      return bytes;
    })().catch((error) => { cache.delete(index); throw error; });
    cache.set(index, promise);
    if (cache.size > 16) cache.delete(cache.keys().next().value!);
    return promise;
  }
  return {
    size: ref.bytes, identity,
    async read(offset, length) {
      const result = new Uint8Array(length);
      for (let read = 0; read < length;) {
        const position = offset + read;
        const page = await load(Math.floor(position / BASE_RANGE));
        const within = position % BASE_RANGE;
        const part = page.subarray(within, within + length - read);
        if (!part.length) throw new Error("Base image read exceeds size");
        result.set(part, read);
        read += part.length;
      }
      return result;
    },
  };
}

export class CheckpointDisk {
  private constructor(
    readonly device: CowDisk,
    readonly base: DiskBaseRef,
    readonly uid: string,
    private readonly blocks: Map<number, Uint8Array>,
  ) {}

  static async open(options: {
    base?: DiskBaseRef;
    kernel?: WebAssembly.Module;
    saved?: DiskManifest;
    chunks?: Iterable<OverlayChunk>;
    fetch?: Fetch;
    signal?: AbortSignal;
  } = {}): Promise<CheckpointDisk> {
    const ref = options.saved?.base ?? options.base ?? { kind: "bundled" };
    let base: DiskBase;
    if (ref.kind === "bundled") {
      const kernel = options.kernel ?? await (defaultKernel ??= loadDefaultKernel());
      const bundled = bundledBoot(kernel).datadisk;
      if (!bundled) throw new Error("The unkernel build has no bundled data disk");
      base = SparseBase.fromKwsparse(await readKwsparse(bundled));
      base.identity = "jaunt:" + await digest(bundled);
    } else {
      base = await openBase(ref, options.fetch ?? fetch, options.signal);
    }

    const blocks = new Map<number, Uint8Array>();
    let previous = -1;
    for (const { index, mask, bytes } of options.chunks ?? []) {
      if (index <= previous || bytes.length !== CHUNK_SIZE) throw new Error("Invalid disk overlay order or size");
      previous = index;
      for (let offset = 0; offset < blocksPerChunk; offset++) {
        if (!(mask & (1 << offset))) continue;
        const block = index * blocksPerChunk + offset;
        if ((block + 1) * BLOCK_SIZE > base.size) throw new Error("Disk overlay exceeds its base image");
        blocks.set(block, bytes.slice(offset * BLOCK_SIZE, (offset + 1) * BLOCK_SIZE));
      }
    }
    const uid = options.saved?.uid ?? crypto.randomUUID();
    let gen = options.saved?.gen ?? 0;
    const store: OverlayStore = {
      name: "jaunt-overlay",
      async open() { return { keys: new Set(blocks.keys()), initialized: true, uid, gen }; },
      async getBlocks(indices) {
        const result = new Map<number, Uint8Array>();
        for (const index of indices) {
          const bytes = blocks.get(index);
          if (bytes) result.set(index, bytes);
        }
        return result;
      },
      async save(puts, deletes, meta) {
        for (const index of deletes) blocks.delete(index);
        for (const [index, bytes] of puts) blocks.set(index, bytes.slice());
        if (meta) gen = meta.gen;
      },
      async clear() { blocks.clear(); },
    };
    const device = await new CowDisk(base, { store }).open();
    if (options.saved && device.snapshotState().identity !== options.saved.identity) throw new Error("Disk identity mismatch");
    return new CheckpointDisk(device, ref, uid, blocks);
  }

  *chunks(): Generator<OverlayChunk> {
    const indices = [...this.blocks.keys()].sort((a, b) => a - b);
    let current: OverlayChunk | undefined;
    for (const block of indices) {
      const index = Math.floor(block / blocksPerChunk);
      if (current?.index !== index) {
        if (current) yield current;
        current = { index, mask: 0, bytes: new Uint8Array(CHUNK_SIZE) };
      }
      const offset = block % blocksPerChunk;
      current.mask |= 1 << offset;
      current.bytes.set(this.blocks.get(block)!, offset * BLOCK_SIZE);
    }
    if (current) yield current;
  }
}
