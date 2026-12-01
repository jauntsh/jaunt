import { init, compress, decompress } from "@bokuweb/zstd-wasm";
import { blake3 } from "hash-wasm";
import { manifestSchema } from "@jauntsh/shared";
import type { KeyEnvelope, Manifest, SealedManifest, StoredManifest } from "@jauntsh/shared";

type Bytes = Uint8Array<ArrayBuffer>;
export type Codec = {
  compress(bytes: Uint8Array): Promise<Bytes> | Bytes;
  decompress(bytes: Uint8Array, size: number): Promise<Bytes> | Bytes;
};

let wasmReady: Promise<void> | undefined;
const initialize = init as (wasmUrl?: string) => Promise<void>;
export function wasmCodec(wasmUrl?: string): Codec {
  return {
    async compress(bytes) {
      await (wasmReady ??= initialize(wasmUrl));
      return new Uint8Array(compress(bytes, 3));
    },
    async decompress(bytes, size) {
      await (wasmReady ??= initialize(wasmUrl));
      // Validate the frame's declared size before zstd allocates output memory.
      if (frameSize(bytes) !== size) throw new Error("Invalid zstd frame size");
      return new Uint8Array(decompress(bytes, { defaultHeapSize: size }));
    },
  };
}

function frameSize(bytes: Uint8Array): number {
  if (bytes.length < 6) return -1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0xfd2fb528) return -1;
  const descriptor = bytes[4];
  const singleSegment = (descriptor & 32) !== 0;
  const dictionaryBytes = [0, 1, 2, 4][descriptor & 3];
  const offset = 5 + (singleSegment ? 0 : 1) + dictionaryBytes;
  const sizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6];
  if (sizeBytes === 0 || bytes.length < offset + sizeBytes) return -1;
  if (sizeBytes === 1) return bytes[offset];
  if (sizeBytes === 2) return view.getUint16(offset, true) + 256;
  if (sizeBytes === 4) return view.getUint32(offset, true);
  return Number(view.getBigUint64(offset, true));
}

export function b64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 16_384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16_384));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function unb64(value: string): Bytes {
  if (!/^[\w-]*$/.test(value)) throw new Error("Invalid base64url");
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
}

const utf8 = new TextEncoder();
const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
export const newKey = () => b64(random(32));

export function keyBytes(key: string): Bytes {
  const bytes = unb64(key);
  if (bytes.byteLength !== 32) throw new Error("Expected a 256-bit machine key");
  return bytes;
}

export const digest = (bytes: Uint8Array) => blake3(bytes);

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.entries(value).filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class ChunkCodec {
  private constructor(
    private readonly codec: Codec,
    private readonly encryptKey?: CryptoKey,
    private readonly signKey?: CryptoKey,
    private readonly manifestKey?: CryptoKey,
  ) {}

  static async create(codec: Codec, key?: string): Promise<ChunkCodec> {
    if (!key) return new ChunkCodec(codec);
    const root = await crypto.subtle.importKey("raw", keyBytes(key), "HKDF", false, ["deriveKey"]);
    const derive = (info: string, algorithm: AesKeyGenParams | HmacImportParams, usages: KeyUsage[]) =>
      crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: utf8.encode("jaunt/1"), info: utf8.encode(info) },
        root, algorithm, false, usages,
      );
    const [aes, hmac, manifest] = await Promise.all([
      derive("chunks", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
      derive("manifest", { name: "HMAC", hash: "SHA-256" }, ["sign", "verify"]),
      derive("manifest/body/v2", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
    ]);
    return new ChunkCodec(codec, aes, hmac, manifest);
  }

  async encode(hash: string, bytes: Uint8Array): Promise<Bytes> {
    const compressed = await this.codec.compress(bytes);
    if (!this.encryptKey) return compressed;
    const iv = random(12);
    const sealed = new Uint8Array(await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: utf8.encode(hash) }, this.encryptKey, compressed,
    ));
    const result = new Uint8Array(iv.length + sealed.length);
    result.set(iv);
    result.set(sealed, iv.length);
    return result;
  }

  async decode(hash: string, bytes: Bytes, size: number): Promise<Bytes> {
    const compressed = this.encryptKey
      ? new Uint8Array(await crypto.subtle.decrypt({
        name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: utf8.encode(hash),
      }, this.encryptKey, bytes.subarray(12)))
      : bytes;
    const decoded = await this.codec.decompress(compressed, size);
    if (decoded.length !== size || await digest(decoded) !== hash) throw new Error("Checkpoint chunk failed integrity verification");
    return decoded;
  }

  async tag(manifest: Manifest): Promise<string | undefined> {
    if (!this.signKey) return;
    const { tag: _, ...data } = manifest;
    return hex(new Uint8Array(await crypto.subtle.sign("HMAC", this.signKey, utf8.encode(canonical(data)))));
  }

  async verify(manifest: Manifest): Promise<void> {
    if (manifest.encryption.alg === "none") return;
    const { tag, ...data } = manifest;
    if (!this.signKey || !tag || !await crypto.subtle.verify(
      "HMAC", this.signKey, Uint8Array.from(tag.match(/../g)!, (byte) => Number.parseInt(byte, 16)),
      utf8.encode(canonical(data)),
    )) throw new Error("Checkpoint manifest authentication failed");
  }

  async seal(manifest: Manifest): Promise<StoredManifest> {
    if (!this.manifestKey) return manifest;
    const { machineId, seq, parent, unkernel: { version, fingerprint } } = manifest;
    const envelope = { format: "jaunt/2", machineId, seq, parent, unkernel: { version, fingerprint } } as const;
    const iv = random(12);
    const data = await crypto.subtle.encrypt({
      name: "AES-GCM", iv, additionalData: utf8.encode(canonical(envelope)),
    }, this.manifestKey, utf8.encode(JSON.stringify(manifest)));
    return { ...envelope, iv: b64(iv), ciphertext: b64(new Uint8Array(data)) };
  }

  async open(stored: StoredManifest): Promise<Manifest> {
    if (stored.format === "jaunt/1") {
      await this.verify(stored);
      return stored;
    }
    if (!this.manifestKey) throw new Error("Use the full Jaunt link or supply the machine key");
    const { iv, ciphertext, ...envelope } = stored satisfies SealedManifest;
    let plaintext: ArrayBuffer;
    try {
      plaintext = await crypto.subtle.decrypt({
        name: "AES-GCM", iv: unb64(iv), additionalData: utf8.encode(canonical(envelope)),
      }, this.manifestKey, unb64(ciphertext));
    } catch (error) {
      throw new Error("Checkpoint manifest authentication failed", { cause: error });
    }
    const manifest = manifestSchema.parse(JSON.parse(new TextDecoder().decode(plaintext)));
    if (manifest.machineId !== envelope.machineId || manifest.seq !== envelope.seq || manifest.parent !== envelope.parent
      || manifest.unkernel.version !== envelope.unkernel.version || manifest.unkernel.fingerprint !== envelope.unkernel.fingerprint
      || manifest.encryption.alg !== "AES-256-GCM") throw new Error("Checkpoint manifest envelope mismatch");
    return manifest;
  }
}

export async function makeHostKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  return { privateKey: pair.privateKey, publicKey: b64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))) };
}

async function exchange(privateKey: CryptoKey, other: string): Promise<CryptoKey> {
  const publicKey = await crypto.subtle.importKey("raw", unb64(other), { name: "ECDH", namedCurve: "P-256" }, false, []);
  return crypto.subtle.deriveKey({ name: "ECDH", public: publicKey }, privateKey, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function wrapKey(key: string, hostKey: string, machineId: string): Promise<KeyEnvelope> {
  const pair = await makeHostKey();
  const iv = random(12);
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(machineId) },
    await exchange(pair.privateKey, hostKey), keyBytes(key),
  );
  return { publicKey: pair.publicKey, iv: b64(iv), data: b64(new Uint8Array(data)) };
}

export async function unwrapKey(envelope: KeyEnvelope, privateKey: CryptoKey, machineId: string): Promise<string> {
  const bytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(envelope.iv), additionalData: utf8.encode(machineId) },
    await exchange(privateKey, envelope.publicKey), unb64(envelope.data),
  );
  return b64(new Uint8Array(bytes));
}
