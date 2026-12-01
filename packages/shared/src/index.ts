import { z } from "zod";

export const UNKERNEL_VERSION = "0.3.0-261130-3ef745b";
export const CHUNK_SIZE = 65_536;
export const BLOCK_SIZE = 4_096;
export const BASE_RANGE = 2 ** 20;
export const LEASE_MS = 30_000;
export const RENEW_MS = 10_000;
export const URL_BATCH = 64;
export const MAX_PACK_BYTES = 8 * 2 ** 20;

export const idSchema = z.string().regex(/^m_[a-f0-9]{32}$/);
export const shareIdSchema = z.string().regex(/^s_[a-f0-9]{32}$/);
export const labelSchema = z.string().trim().min(1).max(80);
export const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const packIdSchema = z.string().regex(/^p_[a-f0-9]{64}$/);
export const objectIdSchema = z.union([hashSchema, packIdSchema]);
export const runtimeVersionSchema = z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/).max(64);
const count = z.number().int().nonnegative();
const httpBaseSchema = z.object({
  kind: z.literal("http"),
  url: z.url({ protocol: /^https?$/ }),
  bytes: count.positive().max(8 * 2 ** 30).multipleOf(512),
  blake3: hashSchema,
  pages: z.array(hashSchema).max(8192).optional(),
}).refine((value) => !value.pages || value.pages.length === Math.ceil(value.bytes / BASE_RANGE), "Invalid base image page index");
export const baseSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("bundled") }), httpBaseSchema]);
const indexedChunks = z.array(z.tuple([count, hashSchema])).max(65_536);
const byteChunks = (limit: number) => z.object({
  bytes: count.positive().max(limit),
  chunkSize: z.literal(CHUNK_SIZE),
  chunks: indexedChunks,
}).superRefine(({ bytes, chunks }, context) => {
  let previous = -1;
  for (const [index] of chunks) {
    if (index <= previous || index * CHUNK_SIZE >= bytes) {
      context.addIssue({ code: "custom", message: "Invalid chunk order or offset" });
      return;
    }
    previous = index;
  }
});

export const draftSchema = z.object({
  format: z.literal("jaunt/1"),
  machineId: idSchema,
  seq: count.positive(),
  parent: count.nullable(),
  createdAt: z.iso.datetime(),
  unkernel: z.object({
    version: runtimeVersionSchema,
    fingerprint: z.string().min(1).max(4096),
    cpus: count.positive().max(64),
    memory64: z.boolean(),
  }),
  kernel: byteChunks(16 * 2 ** 20),
  memory: byteChunks(4 * 2 ** 30),
  disks: z.array(z.object({
    device: z.string().regex(/^wd[a-p]$/),
    identity: z.string().max(1024),
    gen: count,
    uid: z.uuid(),
    base: baseSchema,
    overlay: z.object({
      chunkSize: z.literal(CHUNK_SIZE),
      chunks: z.array(z.tuple([count, hashSchema, count.positive().max(65_535)])).max(65_536),
    }),
  })).max(16),
  distro: httpBaseSchema.optional(),
  packs: z.array(z.tuple([
    hashSchema, packIdSchema, count.max(MAX_PACK_BYTES - 1), count.positive().max(CHUNK_SIZE + 4096),
  ])).max(1_114_112).optional(),
  encryption: z.discriminatedUnion("alg", [
    z.object({ alg: z.literal("AES-256-GCM"), keyId: z.literal("k1") }),
    z.object({ alg: z.literal("none") }),
  ]),
});
export const manifestSchema = draftSchema.extend({ tag: hashSchema.optional() });
export type Manifest = z.infer<typeof manifestSchema>;
export const sealedManifestSchema = z.object({
  format: z.literal("jaunt/2"), machineId: idSchema, seq: count.positive(), parent: count.nullable(),
  unkernel: draftSchema.shape.unkernel.pick({ version: true, fingerprint: true }),
  iv: z.string().regex(/^[a-zA-Z0-9_-]{16}$/),
  ciphertext: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128 * 2 ** 20),
});
export const storedManifestSchema = z.discriminatedUnion("format", [manifestSchema, sealedManifestSchema]);
export type SealedManifest = z.infer<typeof sealedManifestSchema>;
export type StoredManifest = z.infer<typeof storedManifestSchema>;
export type PackLocation = NonNullable<Manifest["packs"]>[number];
export type DiskManifest = Manifest["disks"][number];
export type DiskBaseRef = z.infer<typeof baseSchema>;
export type HttpBaseRef = Extract<DiskBaseRef, { kind: "http" }>;
export type Chunks = Manifest["memory"];
export type Lease = { leaseId: string; expiresAt: string };
export type CheckpointInfo = { seq: number; label: string | null; createdAt: string; rolledBackFrom: number | null };
export type MachineStatus = {
  id: string;
  name: string;
  location: "local" | "cloud" | "saved";
  host?: string;
  seq: number | null;
  leaseHolder?: string;
  browserLeaseExpired?: boolean;
  lastSave?: string;
  size?: number;
};
export type Progress = {
  phase: "snapshot" | "hash" | "upload" | "download" | "restore";
  bytesDone: number;
  bytesTotal: number;
};

export function chunkHashes(manifest: Manifest): string[] {
  const hashes = new Set<string>();
  const lists = [manifest.kernel, manifest.memory, ...manifest.disks.map((disk) => disk.overlay)];
  for (const { chunks } of lists) for (const [, hash] of chunks) hashes.add(hash);
  return [...hashes];
}
export function objectIds(manifest: Manifest): string[] {
  return manifest.packs ? [...new Set(manifest.packs.map(([, pack]) => pack))] : chunkHashes(manifest);
}

export type KeyEnvelope = { publicKey: string; iv: string; data: string };
export type HostOperation =
  | { kind: "run"; machineId: string; seq: number; lease: Lease; token: string; envelope?: KeyEnvelope }
  | { kind: "save"; machineId: string; transferId: string }
  | { kind: "settle"; machineId: string; transferId: string; decision: "stop" | "continue" }
  | { kind: "stop"; machineId: string; leaseId: string }
  | { kind: "attach"; machineId: string; streamId: string }
  | { kind: "terminal"; machineId: string; streamId: string; data: string }
  | { kind: "detach"; machineId: string; streamId: string };
export type HostMessage =
  | { type: "hello"; region: string; publicKey: string }
  | { type: "heartbeat"; machines: string[] }
  | { type: "reply"; requestId: string; result?: unknown; error?: string }
  | { type: "exited"; machineId: string; leaseId: string }
  | { type: "terminal"; streamId: string; data: string }
  | { type: "terminalClosed"; streamId: string };
