import { UNKERNEL_VERSION } from "@jauntsh/shared";
import { decodeSnapshot, encodeSnapshot } from "unkernel";
import type { CreateKernelOptions, KernelHandle } from "unkernel";

export type SnapshotRuntime = {
  version: string;
  encode: typeof encodeSnapshot;
  decode: typeof decodeSnapshot;
};

export type RestoreRuntime = SnapshotRuntime & {
  kernel?: WebAssembly.Module;
  createKernel?: (options: CreateKernelOptions) => Promise<KernelHandle>;
};

export const bundledRuntime: SnapshotRuntime = { version: UNKERNEL_VERSION, encode: encodeSnapshot, decode: decodeSnapshot };
