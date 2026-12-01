import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Jaunt } from "@jauntsh/sdk";
import { nodeCodec, nodeRuntimeLoader } from "@jauntsh/sdk/node";
import { directBackend, NetStack } from "unkernel/node";
import type { KernelSnapshot } from "unkernel/node";

export const configDir = process.env.JAUNT_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "jaunt");
export const runtimeDir = join(configDir, "local");
const configFile = join(configDir, "config.json");
type Config = { token?: string; api?: string };
export type LocalMachine = { id: string; name: string; link: string; socket?: string };
export type Settings = { api: string; token: string; noEncrypt: boolean };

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
    noEncrypt: Boolean(args.noEncrypt),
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

export function kernelOptions(snapshot: KernelSnapshot) {
  if (!snapshot.devices.network) return {};
  const mac = snapshot.devices.network.mac.map((byte) => byte.toString(16).padStart(2, "0")).join(":");
  return { net: new NetStack({ backend: directBackend(), mac }) };
}

export async function client(config: Settings) {
  return new Jaunt({
    apiUrl: config.api, token: config.token, noEncrypt: config.noEncrypt, codec: nodeCodec,
    kernelOptions, loadRuntime: nodeRuntimeLoader(process.env.JAUNT_RUNTIME_DIR),
    reconnect: async (vm) => { await vm.exec("sh", ["-c", "if command -v jaunt-reconnect >/dev/null; then jaunt-reconnect; fi"]); },
  });
}
