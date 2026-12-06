import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Jaunt, publicOnly, restoreNetwork } from "@jauntsh/sdk";
import type { NetworkAccess, RestoreContext } from "@jauntsh/sdk";
import { nodeCodec, nodeRuntimeLoader } from "@jauntsh/sdk/node";
import { directBackend } from "unkernel/node";
import type { KernelSnapshot, NetBackend } from "unkernel/node";

export const configDir = process.env.JAUNT_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "jaunt");
export const runtimeDir = join(configDir, "local");
const configFile = join(configDir, "config.json");
type Config = { token?: string; api?: string };
export type LocalMachine = { id: string; name: string; link: string; socket?: string };
export type Settings = { api: string; token: string; noEncrypt: boolean; network?: NetworkAccess };

async function optionalJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function privateJson(path: string, value: unknown) {
  const tmp = path + "." + randomUUID();
  await writeFile(tmp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
  await rename(tmp, path);
}

export async function writeConfig(config: Config) {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await privateJson(configFile, config);
}

export async function settings(args: { api?: string; noEncrypt?: boolean }): Promise<Settings> {
  const config = await optionalJson<Config>(configFile);
  const token = process.env.JAUNT_TOKEN ?? config?.token;
  if (!token) throw new Error("Run jaunt login or set JAUNT_TOKEN");
  return {
    token, api: args.api ?? process.env.JAUNT_API ?? config?.api ?? "http://127.0.0.1:8787",
    noEncrypt: Boolean(args.noEncrypt), network: networkAccess(process.env.JAUNT_NETWORK),
  };
}

export async function remember(machine: LocalMachine) {
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await privateJson(join(runtimeDir, machine.id + ".json"), machine);
}

export async function localMachines(): Promise<LocalMachine[]> {
  const { readdir } = await import("node:fs/promises");
  const files = await readdir(runtimeDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return (await Promise.all(files.filter((file) => /^m_[a-f0-9]{32}\.json$/.test(file))
    .map((file) => optionalJson<LocalMachine>(join(runtimeDir, file))))).filter((value) => value !== undefined);
}

export function networkAccess(value = "public"): NetworkAccess {
  if (value !== "full" && value !== "public" && value !== "off") throw new Error("JAUNT_NETWORK must be full, public or off");
  return value;
}

export function guestBackend(access: NetworkAccess = "public"): NetBackend {
  return access === "full" ? directBackend() : publicOnly(directBackend());
}

export function kernelOptions(access: NetworkAccess = "public") {
  return (snapshot: KernelSnapshot, { shared }: RestoreContext) => restoreNetwork(snapshot, shared ? "off" : access, directBackend);
}

const BEFORE_SAVE = "if command -v jaunt-presave >/dev/null; then jaunt-presave; fi";

export async function client(config: Settings) {
  return new Jaunt({
    apiUrl: config.api, token: config.token, noEncrypt: config.noEncrypt, codec: nodeCodec,
    kernelOptions: kernelOptions(config.network), loadRuntime: nodeRuntimeLoader(process.env.JAUNT_RUNTIME_DIR),
    revokedRuntimes: process.env.JAUNT_REVOKED_RUNTIMES?.split(",").map((value) => value.trim()).filter(Boolean),
    beforeSave: async (vm) => {
      const result = await vm.exec("sh", ["-c", BEFORE_SAVE]);
      if (result.exitCode !== 0) throw new Error("jaunt-presave failed in the guest, so nothing was saved");
    },
    reconnect: async (vm) => { await vm.exec("sh", ["-c", "if command -v jaunt-reconnect >/dev/null; then jaunt-reconnect; fi"]); },
  });
}
