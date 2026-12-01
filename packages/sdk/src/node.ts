import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { UNKERNEL_VERSION, runtimeVersionSchema } from "@jauntsh/shared";
import * as unkernel from "unkernel/node";
import type { Codec } from "./codec.js";
import type { RestoreRuntime } from "./runtime.js";

export const nodeCodec: Codec = {
  compress: (bytes) => new Uint8Array(zstdCompressSync(bytes, {
    params: { [constants.ZSTD_c_compressionLevel]: 3 },
  })),
  decompress: (bytes, size) => new Uint8Array(zstdDecompressSync(bytes, { maxOutputLength: size })),
};

let bundledModule: Promise<WebAssembly.Module> | undefined;
export function nodeKernel(): Promise<WebAssembly.Module> {
  return bundledModule ??= readFile(unkernel.bundledKernelUrl).then((bytes) => unkernel.loadKernelModule(new Uint8Array(bytes)));
}

export function nodeRuntimeLoader(directory?: string) {
  const cache = new Map<string, Promise<RestoreRuntime>>();
  async function load(version: string): Promise<RestoreRuntime> {
    if (version === UNKERNEL_VERSION) return {
      version, createKernel: unkernel.createKernel, encode: unkernel.encodeSnapshot,
      decode: unkernel.decodeSnapshot, kernel: await nodeKernel(),
    };
    if (!directory) throw new Error("Checkpoint requires the installed unkernel runtime " + version);
    const root = resolve(directory, version, "node_modules", "unkernel");
    try {
      const { version: installed } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as { version: string };
      if (installed !== version) throw new Error("Installed runtime version does not match");
      const sdk = await import(pathToFileURL(resolve(root, "dist", "node.mjs")).href) as typeof unkernel;
      if (typeof sdk.encodeSnapshot !== "function" || typeof sdk.decodeSnapshot !== "function"
        || typeof sdk.createKernel !== "function" || !sdk.bundledKernelUrl) throw new Error("Runtime lacks the checkpoint APIs");
      const kernel = await sdk.loadKernelModule(new Uint8Array(await readFile(sdk.bundledKernelUrl)));
      return { version, createKernel: sdk.createKernel, encode: sdk.encodeSnapshot, decode: sdk.decodeSnapshot, kernel };
    } catch (error) {
      throw new Error("Cannot load installed unkernel runtime " + version, { cause: error });
    }
  }
  return (version: string): Promise<RestoreRuntime> => {
    runtimeVersionSchema.parse(version);
    const existing = cache.get(version);
    if (existing) return existing;
    const pending = load(version).catch((error) => { cache.delete(version); throw error; });
    cache.set(version, pending);
    return pending;
  };
}
