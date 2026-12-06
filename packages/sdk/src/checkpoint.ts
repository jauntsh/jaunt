import { CHUNK_SIZE, manifestSchema, objectIds } from "@jauntsh/shared";
import type { Chunks, HttpBaseRef, Manifest, Progress } from "@jauntsh/shared";
import type { KernelSnapshot } from "unkernel";
import { ChunkCodec, digest } from "./codec.js";
import { CheckpointDisk } from "./disk.js";
import { concurrent } from "./transport.js";
import type { Api } from "./transport.js";
import { downloadObjects, uploadPacks } from "./packs.js";
import type { CheckpointSource } from "./packs.js";
import type { SnapshotRuntime } from "./runtime.js";

type Report = (progress: Progress) => void;

function isZero(bytes: Uint8Array): boolean {
  if (bytes.byteLength % 4 !== 0 || bytes.byteOffset % 4 !== 0) return !bytes.some(Boolean);
  return !new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4).some(Boolean);
}

async function sliceChunks(bytes: Uint8Array, sparse: boolean, add: (bytes: Uint8Array) => Promise<string>): Promise<Chunks> {
  const views: [number, Uint8Array][] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    const chunk = bytes.subarray(offset, offset + CHUNK_SIZE);
    if (!sparse || !isZero(chunk)) views.push([offset / CHUNK_SIZE, chunk]);
  }
  const chunks = await concurrent(views, 8, async ([index, chunk]): Promise<[number, string]> => [index, await add(chunk)]);
  return { bytes: bytes.length, chunkSize: CHUNK_SIZE, chunks };
}

export async function uploadCheckpoint(options: {
  api: Api; codec: ChunkCodec; machineId: string; leaseId: string;
  snapshot: KernelSnapshot; parent: number | null; encrypted: boolean;
  disks: CheckpointDisk[]; distro?: HttpBaseRef; report: Report; signal: AbortSignal;
  runtime: SnapshotRuntime; previous?: Manifest;
  label?: string;
}): Promise<{ manifest: Manifest; uploadedBytes: number; uploadedObjects: number }> {
  const { api, codec, machineId, snapshot, parent, disks, distro, report, signal } = options;
  const sources = new Map<string, Uint8Array>();
  let hashed = 0;
  const add = async (bytes: Uint8Array) => {
    signal.throwIfAborted();
    const hash = await digest(bytes);
    sources.set(hash, bytes);
    hashed += bytes.length;
    return hash;
  };
  report({ phase: "hash", bytesDone: 0, bytesTotal: snapshot.memory.length });
  const kernel = await sliceChunks(options.runtime.encode({ ...snapshot, memory: new Uint8Array() }), false, add);
  const memory = await sliceChunks(snapshot.memory, true, add);
  const diskOffset = distro ? 1 : 0;
  const expectedDisks = disks.length + diskOffset;
  if (expectedDisks !== snapshot.disks.length) throw new Error("Attach every writable disk as a Jaunt CheckpointDisk and supply the distro reference");
  const diskManifests: Manifest["disks"] = [];
  for (const [position, disk] of disks.entries()) {
    const deviceIndex = position + diskOffset;
    const saved = snapshot.disks[deviceIndex];
    const state = disk.device.snapshotState();
    if (state.identity !== saved.identity || state.gen !== saved.gen) throw new Error("The disk was not sealed with this checkpoint");
    const chunks: Manifest["disks"][number]["overlay"]["chunks"] = [];
    for (const { index, mask, bytes } of disk.chunks()) chunks.push([index, await add(bytes), mask]);
    diskManifests.push({
      device: "wd" + String.fromCharCode(97 + deviceIndex), identity: saved.identity, gen: saved.gen,
      base: disk.base, uid: disk.uid, overlay: { chunkSize: CHUNK_SIZE, chunks },
    });
  }
  if (snapshot.disks.some((disk) => disk.stamp !== undefined && !distro)) throw new Error("An attached disk has a host-local stamp");
  report({ phase: "hash", bytesDone: hashed, bytesTotal: hashed });

  const manifest: Manifest = {
    format: "jaunt/1", machineId, parent, seq: (parent ?? 0) + 1, createdAt: new Date().toISOString(),
    unkernel: {
      version: options.runtime.version, fingerprint: snapshot.fingerprint,
      cpus: snapshot.cpus ?? 1, memory64: snapshot.memory64,
    },
    kernel, memory, disks: diskManifests, distro,
    encryption: options.encrypted ? { alg: "AES-256-GCM", keyId: "k1" } : { alg: "none" },
  };
  let processedBytes = 0;
  const total = [...sources.values()].reduce((sum, bytes) => sum + bytes.length, 0);
  report({ phase: "upload", bytesDone: 0, bytesTotal: total });
  const { packs, uploadedBytes, uploadedObjects } = await uploadPacks({
    api, codec, machineId, leaseId: options.leaseId, signal, sources, previous: options.previous,
    progress(bytes) {
      processedBytes += bytes;
      report({ phase: "upload", bytesDone: processedBytes, bytesTotal: total });
    },
  });
  manifest.packs = packs;
  manifest.tag = await codec.tag(manifest);
  manifestSchema.parse(manifest);
  await api.request(
    "/v1/machines/" + machineId + "/manifests", {
      manifest: await codec.seal(manifest), leaseId: options.leaseId, objects: objectIds(manifest), label: options.label,
    }, signal,
  );
  return { manifest, uploadedBytes, uploadedObjects };
}

const DEFAULT_MAX_RESTORE_BYTES = 8 * 2 ** 30;

export async function downloadCheckpoint(options: {
  api: CheckpointSource; codec: ChunkCodec; manifest: Manifest; kernel?: WebAssembly.Module;
  assetFetch?: typeof fetch; report: Report; signal?: AbortSignal; runtime: SnapshotRuntime; maxBytes?: number;
}): Promise<{ snapshot: KernelSnapshot; disks: CheckpointDisk[] }> {
  const { api, codec, manifest, signal, report } = options;
  await codec.verify(manifest);
  let done = 0;
  if (manifest.memory.bytes % CHUNK_SIZE !== 0) throw new Error("Invalid checkpoint memory size");
  const needed = manifest.disks.reduce((sum, disk) => sum + disk.overlay.chunks.length * CHUNK_SIZE, manifest.kernel.bytes + manifest.memory.bytes);
  const limit = options.maxBytes ?? DEFAULT_MAX_RESTORE_BYTES;
  if (needed > limit) {
    const mib = (bytes: number) => Math.ceil(bytes / 2 ** 20);
    throw new Error(`This checkpoint needs ${mib(needed)} MiB of memory to restore, over this restore's ${mib(limit)} MiB limit`);
  }
  const consumers: { hash: string; size: number; put: (data: Uint8Array) => void }[] = [];
  let total = 0;
  const receive = (hash: string, size: number, put: (data: Uint8Array) => void) => {
    total += size;
    consumers.push({ hash, size, put(data) {
      put(data);
      done += size;
      report({ phase: "download", bytesDone: done, bytesTotal: total });
    } });
  };
  const allocate = (layout: Chunks, sparse: boolean) => {
    if (!sparse && layout.chunks.length !== Math.ceil(layout.bytes / CHUNK_SIZE)) throw new Error("Checkpoint metadata is incomplete");
    const bytes = new Uint8Array(layout.bytes);
    for (const [index, hash] of layout.chunks) {
      const offset = index * CHUNK_SIZE;
      receive(hash, Math.min(CHUNK_SIZE, layout.bytes - offset), (chunk) => bytes.set(chunk, offset));
    }
    return bytes;
  };
  const kernel = allocate(manifest.kernel, false);
  const memory = allocate(manifest.memory, true);
  const overlays = manifest.disks.map((disk) => {
    const records: { index: number; mask: number; bytes: Uint8Array }[] = [];
    for (const [index, hash, mask] of disk.overlay.chunks) {
      receive(hash, CHUNK_SIZE, (bytes) => records.push({ index, mask, bytes }));
    }
    return records;
  });
  report({ phase: "download", bytesDone: 0, bytesTotal: total });
  await downloadObjects({ api, codec, manifest, consumers, signal });
  const metadata = options.runtime.decode(kernel);
  if (metadata.memory.byteLength !== 0 || metadata.fingerprint !== manifest.unkernel.fingerprint
    || (metadata.cpus ?? 1) !== manifest.unkernel.cpus || metadata.memory64 !== manifest.unkernel.memory64) {
    throw new Error("Checkpoint metadata does not match the manifest");
  }
  const diskOffset = manifest.distro ? 1 : 0;
  if (metadata.disks.length !== manifest.disks.length + diskOffset) throw new Error("Checkpoint disks do not match the manifest");

  const disks = [];
  for (const [position, disk] of manifest.disks.entries()) {
    const deviceIndex = position + diskOffset;
    const device = metadata.disks[deviceIndex];
    if (disk.device !== "wd" + String.fromCharCode(97 + deviceIndex) || disk.identity !== device.identity || disk.gen !== device.gen) {
      throw new Error("Checkpoint disk configuration mismatch");
    }
    const chunks = overlays[position];
    chunks.sort((a, b) => a.index - b.index);
    disks.push(await CheckpointDisk.open({ saved: disk, chunks, kernel: options.kernel, fetch: options.assetFetch, signal }));
  }
  report({ phase: "download", bytesDone: total, bytesTotal: total });
  return { snapshot: { ...metadata, memory }, disks };
}
