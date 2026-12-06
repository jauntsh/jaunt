#!/usr/bin/env node
import { fork } from "node:child_process";
import { stat } from "node:fs/promises";
import { request } from "node:http";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { defineCommand, runMain } from "citty";
import { WebSocket } from "ws";
import { client, localMachines, settings, writeConfig } from "./config.js";
import type { LocalMachine } from "./config.js";
import type { Job } from "./daemon.js";
import { boot } from "./boot.js";

const common = {
  api: { type: "string", description: "Jaunt API origin" },
  json: { type: "boolean", description: "Output JSON where applicable" },
  encrypt: { type: "boolean", default: true, description: "Use --no-encrypt for local debugging" },
} as const;
const ref = { type: "positional", description: "Machine name, ID, or full link", required: true } as const;
const selection = { type: "positional", description: "Local machine name or ID", required: false } as const;
const bootArguments = {
  distro: { type: "string", default: "alpine", description: "Alpine, Debian, or bundled base" },
  mem: { type: "string", default: "512", description: "Guest memory in MiB" },
} as const;

function config(args: { api?: string; encrypt: boolean }) { return settings({ api: args.api, noEncrypt: !args.encrypt }); }
function print(output: unknown, json: boolean | undefined, text?: string) {
  process.stdout.write((json || !text ? JSON.stringify(output) : text) + "\n");
}

async function lookup(value?: string, running = false) {
  const machines = await localMachines();
  const matches = [];
  for (const item of machines) {
    if (value && value !== item.id && value !== item.name) continue;
    if (running && (!item.socket || !await stat(item.socket).then((info) => info.isSocket(), () => false))) continue;
    matches.push(item);
  }
  if (matches.length > 1) throw new Error("Specify a unique machine ID");
  return matches[0];
}

function start(job: Job): Promise<LocalMachine> {
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL("./daemon.js", import.meta.url)), [], {
      detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const timeout = setTimeout(() => { child.kill(); reject(new Error("Local guest launch timed out")); }, 200_000);
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("exit", () => { clearTimeout(timeout); reject(new Error("Local guest process exited")); });
    child.once("message", (result: { entry?: LocalMachine; error?: string }) => {
      clearTimeout(timeout);
      child.disconnect();
      child.unref();
      if (result.entry) resolve(result.entry);
      else reject(new Error(result.error ?? "Local guest failed to start"));
    });
    child.send(job);
  });
}

function localAction(socketPath: string, path: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST" }, (res) => {
      const portions: Buffer[] = [];
      res.on("data", (bytes: Buffer) => portions.push(bytes));
      res.on("error", reject);
      res.on("end", () => {
        try {
          const result = JSON.parse(Buffer.concat(portions).toString()) as Record<string, unknown>;
          if (res.statusCode === 200) resolve(result);
          else reject(new Error(String(result.error ?? "Local guest request failed")));
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function terminal(url: string | URL, token?: string) {
  const ws = new WebSocket(url, token ? { headers: { authorization: "Bearer " + token } } : undefined);
  const input = process.stdin;
  const raw = input.isTTY && input.isRaw;
  let escape = false;
  return new Promise<void>((resolve, reject) => {
    function onInput(chunk: Buffer) {
      const bytes: number[] = [];
      for (const byte of chunk) {
        if (escape) {
          escape = false;
          if (byte === 100) { ws.close(); return; }
          bytes.push(1, byte);
        } else if (byte === 1) escape = true;
        else bytes.push(byte);
      }
      for (let offset = 0; offset < bytes.length; offset += 4096) ws.send(Buffer.from(bytes.slice(offset, offset + 4096)));
    }
    ws.once("open", () => {
      if (input.isTTY) input.setRawMode(true);
      input.on("data", onInput);
      input.resume();
    });
    ws.on("message", (value: Buffer) => process.stdout.write(value));
    ws.once("error", reject);
    ws.once("close", (code) => {
      input.removeListener("data", onInput);
      input.pause();
      if (input.isTTY) input.setRawMode(Boolean(raw));
      if (code === 1000 || code === 1005) resolve();
      else reject(new Error("Terminal connection closed (" + code + ")"));
    });
  });
}
const localTerminal = (machine: LocalMachine) => terminal("ws+unix://" + machine.socket + ":/terminal");

async function loginToken() {
  if (process.env.JAUNT_TOKEN) return process.env.JAUNT_TOKEN;
  const input = process.stdin;
  if (!input.isTTY) {
    const reader = createInterface({ input, output: process.stderr });
    try { return (await reader.question("Jaunt API token: ")).trim(); }
    finally { reader.close(); }
  }
  process.stderr.write("Jaunt API token: ");
  const wasRaw = input.isRaw;
  try {
    input.setRawMode(true);
    return await new Promise<string>((resolve, reject) => {
      let token = "";
      const read = (bytes: Buffer) => {
        for (const byte of bytes) {
          if (byte === 3 || byte === 4 || byte === 10 || byte === 13) {
            input.removeListener("data", read);
            if (byte === 3 || byte === 4) reject(new Error("Login cancelled"));
            else resolve(token.trim());
            return;
          }
          if (byte === 8 || byte === 127) token = token.slice(0, -1);
          else if (byte >= 32 && byte < 127 && token.length < 4096) token += String.fromCharCode(byte);
        }
      };
      input.on("data", read);
      input.resume();
    });
  } finally { input.setRawMode(wasRaw); input.pause(); process.stderr.write("\n"); }
}

const login = defineCommand({
  meta: { description: "Store the API token" }, args: common,
  async run({ args }) {
    const token = await loginToken();
    if (!token) throw new Error("An API token is required");
    const api = args.api ?? process.env.JAUNT_API ?? "http://127.0.0.1:8787";
    await client({ api, token, noEncrypt: false }).then((jaunt) => jaunt.list());
    await writeConfig({ api, token });
    print({ api }, args.json, "Saved Jaunt API credentials");
  },
});
const run = defineCommand({
  meta: { description: "Boot a local Linux machine" },
  args: { ...common, ...bootArguments, name: { type: "string" }, network: { type: "boolean" } },
  async run({ args }) {
    const entry = await start({
      config: await config(args), kind: "run", name: args.name ?? "scratch",
      distro: args.distro, mem: Number(args.mem), network: args.network,
    });
    if (args.json) print({ id: entry.id, name: entry.name }, true);
    else await localTerminal(entry);
  },
});
const save = defineCommand({
  meta: { description: "Checkpoint a local machine and print its link" },
  args: { ...common, target: selection, label: { type: "string" }, stop: { type: "boolean" } },
  async run({ args }) {
    const machine = await lookup(args.target, true);
    if (!machine?.socket) throw new Error("No matching local machine");
    const query = new URLSearchParams();
    if (args.label !== undefined) query.set("label", args.label);
    if (args.stop) query.set("stop", "1");
    const result = await localAction(machine.socket, "/save?" + query);
    print(result, args.json, String(result.link));
  },
});
const share = defineCommand({
  meta: { description: "Create a link to an independent copy of a saved checkpoint" },
  args: { ...common, target: ref, label: { type: "string" } },
  async run({ args }) {
    const jaunt = await client(await config(args));
    const stored = await lookup(args.target);
    const result = await jaunt.connect(stored?.link ?? args.target, process.env.JAUNT_KEY).share({ label: args.label });
    console.error("This link opens a full copy of the machine as saved: its memory and disks, with any keys, tokens or shell history in them. Anyone holding it can open that copy until " + result.expiresAt + ".");
    print(result, args.json, result.link);
  },
});
const browserLink = defineCommand({
  meta: { description: "Create a one-hour link that resumes on open" },
  args: { ...common, target: ref, save: { type: "boolean", description: "Let the browser save back over this machine" } },
  async run({ args }) {
    const jaunt = await client(await config(args));
    const stored = await lookup(args.target);
    const result = await jaunt.connect(stored?.link ?? args.target, process.env.JAUNT_KEY).browserLink({ save: args.save });
    console.error(result.save
      ? "Anyone holding this link can resume the machine for an hour and save over it. The browser asks before its first save."
      : "Anyone holding this link can resume the machine for an hour. Saving is off; pass --save to allow it.");
    print(result, args.json, result.link);
  },
});
const push = defineCommand({
  meta: { description: "Move a running local machine to a cloud host" },
  args: { ...common, target: selection, region: { type: "string" } },
  async run({ args }) {
    const machine = await lookup(args.target, true);
    if (!machine?.socket) throw new Error("No matching local machine");
    const result = await localAction(machine.socket, args.region ? "/push?region=" + encodeURIComponent(args.region) : "/push");
    print(result, args.json, "Resumed on " + result.hostId + "\n" + result.link);
  },
});

function resumeCommand(kind: "resume" | "pull") {
  return defineCommand({
    meta: { description: kind === "pull" ? "Bring a cloud machine back to this host" : "Restore a saved machine locally" },
    args: { ...common, target: ref },
    async run({ args }) {
      const stored = await lookup(args.target);
      const entry = await start({ config: await config(args), kind, link: stored?.link ?? args.target, key: process.env.JAUNT_KEY });
      if (args.json) print({ id: entry.id, name: entry.name }, true);
      else await localTerminal(entry);
    },
  });
}

const attach = defineCommand({
  meta: { description: "Attach to a local or cloud terminal" }, args: { ...common, target: ref },
  async run({ args }) {
    const local = await lookup(args.target, true);
    if (local?.socket) return localTerminal(local);
    const settings = await config(args);
    const stored = await lookup(args.target);
    const jaunt = await client(settings);
    const machine = jaunt.connect(stored?.link ?? args.target);
    const remote = new URL("/v1/machines/" + machine.id + "/attach", settings.api);
    remote.protocol = remote.protocol === "https:" ? "wss:" : "ws:";
    await terminal(remote, settings.token);
  },
});
const list = defineCommand({
  meta: { description: "List machines and their last checkpoint" }, args: common,
  async run({ args }) {
    const items = await client(await config(args)).then((jaunt) => jaunt.list());
    if (args.json) print(items, true);
    else console.table(items.map(({ id, name, location, lastSave, size, browserLeaseExpired }) => ({
      id, name, location, lastSave, memoryBytes: size, ...(browserLeaseExpired ? { lease: "browser expired" } : {}),
    })));
  },
});
const remove = defineCommand({
  meta: { description: "Delete a stopped machine" }, args: { ...common, target: ref },
  async run({ args }) {
    const jaunt = await client(await config(args));
    const stored = await lookup(args.target);
    const { id } = jaunt.connect(stored?.link ?? args.target);
    await jaunt.delete(id);
    print({ id, deleted: true }, args.json, "Deleted " + id);
  },
});
const recover = defineCommand({
  meta: { description: "Clear an expired lease from a browser you have closed" },
  args: { ...common, target: ref, closed: { type: "boolean", description: "Confirm the previous browser tab has closed" } },
  async run({ args }) {
    if (!args.closed) throw new Error("Close the old browser tab and pass --closed");
    const jaunt = await client(await config(args));
    const stored = await lookup(args.target);
    const { id } = jaunt.connect(stored?.link ?? args.target);
    await jaunt.recoverBrowserLease(id, { previousTabClosed: true });
    print({ id, recovered: true }, args.json, "Cleared the expired browser lease");
  },
});
const bench = defineCommand({
  meta: { description: "Measure checkpoint and resume" },
  args: { ...common, ...bootArguments, "dirty-mib": { type: "string", default: "0", description: "Fill a tmpfs with this many MiB of random bytes" } },
  async run({ args }) {
    const dirty = Number(args["dirty-mib"]);
    if (!Number.isInteger(dirty) || dirty < 0 || dirty > Number(args.mem) / 2) throw new Error("--dirty-mib must be between zero and half of --mem");
    const jaunt = await client(await config(args));
    const machine = await boot(jaunt, { name: "benchmark-" + args.mem, distro: args.distro, mem: Number(args.mem) });
    let restored;
    try {
      const ready = await machine.kernel!.exec("sync", []);
      if (ready.exitCode !== 0) throw new Error("Guest did not finish writing its boot data");
      if (dirty) {
        const prepared = await machine.kernel!.exec("sh", ["-c", [
          "set -eu",
          "mkdir -p /mnt/jaunt-bench",
          'mount -t tmpfs -o "size=$1"m tmpfs /mnt/jaunt-bench',
          'dd if=/dev/urandom of=/mnt/jaunt-bench/random bs=1M "count=$1"',
        ].join("\n"), "sh", String(dirty)], { user: 0 });
        if (prepared.exitCode !== 0) throw new Error("Cannot fill guest memory: " + prepared.stderr);
      }
      const first = await machine.save();
      const next = await machine.save({ stop: true });
      const started = performance.now();
      const restorePhases: Record<string, number> = {};
      restored = await jaunt.resumeMachine(next.link, {
        onProgress: (progress) => { restorePhases[progress.phase] ??= performance.now() - started; },
      });
      print({
        memoryMiB: Number(args.mem), dirtyMiB: dirty, initialUploadBytes: first.uploadedBytes, initialObjects: first.uploadedObjects, saveMs: first.ms,
        incrementalUploadBytes: next.uploadedBytes, incrementalObjects: next.uploadedObjects, incrementalSaveMs: next.ms,
        resumeMs: performance.now() - started, restorePhases,
      }, args.json);
    } finally {
      await restored?.stop().catch(() => undefined);
      await machine.stop().catch(() => undefined);
      await jaunt.delete(machine.id).catch(() => undefined);
    }
  },
});

await runMain(defineCommand({
  meta: { name: "jaunt", version: "0.1.0", description: "Save and move unkernel machines" },
  subCommands: { login, run, save, share, "browser-link": browserLink, push, resume: resumeCommand("resume"), pull: resumeCommand("pull"), attach, ls: list, rm: remove, recover, bench },
}));
