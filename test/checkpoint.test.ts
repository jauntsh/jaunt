import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CheckpointDisk, Jaunt, describeImage, fetchDistroImage, wasmCodec } from "@jauntsh/sdk";
import type { Machine, RestoreRuntime } from "@jauntsh/sdk";
import { nodeCodec, nodeKernel, nodeRuntimeLoader } from "@jauntsh/sdk/node";
import { createKernel, directBackend } from "unkernel/node";
import type { Pty } from "unkernel/node";
import { connectAgent } from "@jauntsh/agent";
import { WebSocket } from "ws";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { ChunkCodec } from "../packages/sdk/src/codec.js";
import { fixture } from "./fixture.js";
import { verifyBackendContract } from "./backend-contract.js";

let env: Awaited<ReturnType<typeof fixture>>;
let kernel: WebAssembly.Module;
let jaunt: Jaunt;
beforeAll(async () => {
  env = await fixture({ web: true });
  kernel = await nodeKernel();
  jaunt = new Jaunt({ apiUrl: env.apiUrl, token: env.token, codec: nodeCodec, createKernel, kernel });
}, 25_000);
afterAll(async () => { await env?.close(); }, 20_000);

async function readUntil(shell: Pty, expression: RegExp) {
  const reader = shell.output.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Terminal ended: " + output);
      output += decoder.decode(value, { stream: true });
      const match = output.match(expression);
      if (match) return match[0];
    }
  } finally { reader.releaseLock(); }
}

async function running(name: string, network = false, runtime?: RestoreRuntime) {
  const module = runtime?.kernel ?? kernel;
  const disk = await CheckpointDisk.open({ kernel: module });
  const factory: NonNullable<RestoreRuntime["createKernel"]> = runtime?.createKernel ?? createKernel;
  const vm = await factory({
    kernel: module, disks: [disk.device], memoryMiB: 64, cpus: 1, net: network ? directBackend() : undefined,
  });
  try {
    const machine = await jaunt.attach(vm, { name, disks: [disk], runtime });
    const shell = await vm.spawn("sh", ["-c", [
      "set -eu",
      "grep -q ' /data ' /proc/mounts",
      "nonce=$(cat /proc/sys/kernel/random/uuid)",
      "echo restored-file >/data/jaunt-proof",
      "sync",
      'echo "READY $$ $nonce"',
      'while read reply; do echo 3 >/proc/sys/vm/drop_caches; echo "resumed-$$-$nonce-$(cat /data/jaunt-proof)-$reply"; done',
    ].join("\n")], { detachable: true });
    const before = await readUntil(shell, /READY \d+ [\da-f-]{36}/);
    return { machine, shell, before };
  } catch (error) { vm.stop(); throw error; }
}

async function proof(machine: Machine, before: string, reply = "verified") {
  const shell = await machine.kernel!.attach(machine.ttys[0]);
  expect(shell).toBeDefined();
  await shell!.write(reply + "\n");
  const result = await readUntil(shell!, new RegExp("resumed-\\d+-[\\da-f-]{36}-restored-file-" + reply + "\\b"));
  expect(result).toBe(before.replace("READY ", "resumed-").replace(" ", "-") + "-restored-file-" + reply);
}

async function cloudProof(path: string, expected: string) {
  const url = new URL(path, env.apiUrl);
  url.protocol = "ws:";
  const socket = new WebSocket(url, { headers: { authorization: "Bearer " + env.token } });
  let output = "";
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Cloud terminal reply timed out")), 5000);
      socket.once("open", () => socket.send("cloudproof\n"));
      socket.once("error", (error) => { clearTimeout(timer); reject(error); });
      socket.on("message", (bytes) => {
        output += bytes.toString();
        if (output.includes(expected)) { clearTimeout(timer); resolve(); }
      });
    });
  } finally { socket.terminate(); }
}

describe("Jaunt checkpoints", () => {
  it("preserves storage, lease, and publication invariants across the backend contract", async () => {
    await verifyBackendContract(env.db, env.storage);
  }, 20_000);

  it("serves resume assets, scopes browser authorization, and saves the restored browser lease", async () => {
    const { machine, before } = await running("browser session");
    const { machine: other } = await running("separate machine");
    let restored: Machine | undefined;
    try {
      const { link, seq } = await machine.save({ stop: true });
      const response = await fetch(link);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toContain("Save and stop");
      const wasm = await fetch(env.apiUrl + "/assets/jaunt/unkernel.wasm", { method: "HEAD" });
      expect(wasm.headers.get("content-type")).toBe("application/wasm");
      const path = `/v1/machines/${machine.id}/browser-session`;
      expect((await fetch(env.apiUrl + path, { method: "POST" })).status).toBe(401);
      expect(response.headers.get("permissions-policy")).toContain("camera=()");
      const readOnly = await machine.browserLink();
      const readOnlyAccess = new URLSearchParams(new URL(readOnly.link).hash.slice(1));
      expect(readOnly.save).toBe(false);
      expect(readOnlyAccess.get("w")).toBeNull();
      const viewer = new Jaunt({ apiUrl: env.apiUrl, token: readOnlyAccess.get("b")!, kernel, createKernel, codec: nodeCodec, browserLease: true });
      restored = await viewer.resumeMachine(readOnly.link);
      await expect(restored.save()).rejects.toThrow();
      await restored.stop();
      restored = undefined;
      expect(await machine.status()).toMatchObject({ location: "saved", seq });
      const browserLink = await machine.browserLink({ save: true });
      const url = new URL(browserLink.link);
      const access = new URLSearchParams(url.hash.slice(1));
      expect(url.pathname).toBe(new URL(link).pathname);
      expect(access.get("k")).toBe(machine.key);
      expect(access.get("w")).toBe("1");
      expect(Date.parse(browserLink.expiresAt)).toBeGreaterThan(Date.now());
      const token = access.get("b")!;
      expect(token).toMatch(/^browser\./);
      const browser = new Jaunt({ apiUrl: env.apiUrl, token, kernel, createKernel, codec: nodeCodec, browserLease: true });
      await expect(browser.list()).rejects.toMatchObject({ status: 401 });
      await expect(browser.connect(other.id).status()).rejects.toMatchObject({ status: 401 });
      await expect(browser.api.urls("urls", machine.id, ["p_" + "0".repeat(64)], undefined, undefined, seq)).rejects.toMatchObject({ status: 404 });
      const badLink = new URL(link);
      badLink.hash = "k=" + Buffer.alloc(32).toString("base64url");
      await expect(browser.resumeMachine(badLink.href)).rejects.toThrow("authentication failed");
      expect((await machine.status()).location).toBe("saved");
      restored = await browser.resumeMachine(browserLink.link);
      expect((await machine.status()).leaseHolder).toBe("browser");
      await expect(jaunt.resumeMachine(link)).rejects.toMatchObject({ status: 409 });
      await proof(restored, before, "browser");
      const write = await restored.kernel!.exec("sh", ["-c", "echo phone >/data/from-phone"]);
      expect(write.exitCode).toBe(0);
      expect((await restored.save({ stop: true })).seq).toBe(seq + 1);
      restored = await jaunt.resumeMachine(link);
      const file = await restored.kernel!.exec("cat", ["/data/from-phone"]);
      expect(file.stdout).toContain("phone");
    } finally { await restored?.stop(); await other.stop(); await machine.stop(); }
  }, 50_000);

  it("rolls a live guest back to a named checkpoint and preserves its head and source on restore failure", async () => {
    const { machine, before, shell } = await running("historical rollback");
    try {
      const mark = await machine.save({ label: "before" });
      await machine.kernel!.exec("sh", ["-c", "echo after >/data/jaunt-proof"]);
      const suffix = await machine.save({ label: "after" });
      await expect(machine.save({ label: "before" })).rejects.toThrow();
      expect((await machine.status()).seq).toBe(suffix.seq);
      const source = machine.kernel;
      await expect(machine.rollback({ label: "before", createKernel: async () => { throw new Error("cannot restore test checkpoint"); } }))
        .rejects.toThrow("cannot restore test checkpoint");
      expect(machine.kernel).toBe(source);
      expect((await machine.status()).seq).toBe(suffix.seq);
      await shell.write("still-running\n");
      await readUntil(shell, /after-still-running/);
      const rolled = await machine.rollback({ label: "before" });
      expect(rolled).toEqual({ seq: suffix.seq + 1, rolledBackFrom: mark.seq });
      expect(machine.kernel).not.toBe(source);
      await proof(machine, before);
      expect((await machine.checkpoints()).map(({ seq, label, rolledBackFrom }) => ({ seq, label, rolledBackFrom }))).toEqual([
        { seq: 3, label: null, rolledBackFrom: 1 }, { seq: 2, label: "after", rolledBackFrom: null }, { seq: 1, label: "before", rolledBackFrom: null },
      ]);
      await machine.stop();
      expect((await machine.rollback({ seq: suffix.seq })).seq).toBe(4);
      const file = await machine.kernel!.exec("cat", ["/data/jaunt-proof"]);
      expect(file.stdout).toContain("after");
    } finally { await machine.stop(); }
  }, 50_000);

  it("opens a pinned checkpoint as a separate copy and enforces share scope and revocation", async () => {
    const { machine, before } = await running("share checkpoint");
    let copy: Awaited<ReturnType<Jaunt["openShare"]>> | undefined;
    try {
      const pinned = await machine.save({ label: "repro" });
      const share = await machine.share({ label: "repro" });
      expect(share.seq).toBe(pinned.seq);
      await machine.kernel!.exec("sh", ["-c", "echo owner >/data/jaunt-proof"]);
      const latest = await machine.save();
      const page = await fetch(share.link);
      expect(page.headers.get("content-type")).toContain("text/html");
      const guest = new Jaunt({ apiUrl: env.apiUrl, token: "", kernel, createKernel, codec: nodeCodec });
      copy = await guest.openShare(share.link);
      const pty = await copy.kernel.attach(copy.ttys[0]);
      await pty!.write("shared\n");
      expect(await readUntil(pty!, /resumed-\d+-[\da-f-]{36}-restored-file-shared/))
        .toBe(before.replace("READY ", "resumed-").replace(" ", "-") + "-restored-file-shared");
      await copy.kernel.exec("sh", ["-c", "echo recipient >/data/jaunt-proof"]);
      expect((await machine.kernel!.exec("cat", ["/data/jaunt-proof"])).stdout).toContain("owner");
      expect((await machine.status()).seq).toBe(latest.seq);
      const grant = new URLSearchParams(new URL(share.link).hash.slice(1)).get("g")!;
      const shareClient = new Jaunt({ apiUrl: env.apiUrl, token: grant });
      await expect(shareClient.connect(machine.id).status()).rejects.toMatchObject({ status: 401 });
      const old = await jaunt.manifest(machine.id, pinned.seq);
      const head = await jaunt.manifest(machine.id, latest.seq);
      const oldPacks = new Set(old.packs!.map(([, id]) => id));
      const unrelatedPack = head.packs!.find(([, id]) => !oldPacks.has(id))![1];
      await expect(shareClient.api.request(`/v1/shares/${share.id}/urls`, { hashes: [unrelatedPack] })).rejects.toMatchObject({ status: 404 });
      await machine.revokeShare(share.id);
      await expect(guest.openShare(share.link)).rejects.toMatchObject({ status: 404 });
    } finally { await copy?.kernel.stop(); await machine.stop(); }
  }, 50_000);

  it("opens a networked machine's share with its network unplugged", async () => {
    const { machine, before } = await running("networked share", true);
    let copy: Awaited<ReturnType<Jaunt["openShare"]>> | undefined;
    try {
      await machine.save();
      const share = await machine.share();
      const guest = new Jaunt({ apiUrl: env.apiUrl, token: "", kernel, createKernel, codec: nodeCodec });
      copy = await guest.openShare(share.link);
      const pty = await copy.kernel.attach(copy.ttys[0]);
      await pty!.write("offline\n");
      expect(await readUntil(pty!, /resumed-\d+-[\da-f-]{36}-restored-file-offline/))
        .toBe(before.replace("READY ", "resumed-").replace(" ", "-") + "-restored-file-offline");
    } finally { await copy?.kernel.stop(); await machine.stop(); }
  }, 50_000);

  it("refuses revoked runtimes and checkpoints over the restore limit", async () => {
    const { machine } = await running("restore policy");
    try {
      const { link } = await machine.save({ stop: true });
      expect(await (await fetch(env.apiUrl + "/v1/runtimes")).json()).toEqual({ revoked: [] });
      const { unkernel } = await jaunt.manifest(link, "latest");
      for (const entry of [unkernel.version, unkernel.fingerprint]) {
        const revoked = new Jaunt({ apiUrl: env.apiUrl, token: env.token, codec: nodeCodec, createKernel, kernel, revokedRuntimes: [entry] });
        await expect(revoked.resumeMachine(link)).rejects.toThrow("has been revoked");
      }
      await expect(jaunt.resumeMachine(link, { maxBytes: 2 ** 20 })).rejects.toThrow("MiB limit");
      expect((await machine.status()).location).toBe("saved");
    } finally { await machine.stop(); }
  }, 50_000);

  it("restores guest RAM and dirty disk blocks and deduplicates unchanged chunks", async () => {
    const { machine, before } = await running("round trip");
    let restored;
    try {
      const first = await machine.save();
      expect(first.uploadedBytes).toBeGreaterThan(1);
      expect(first.uploadedObjects).toBe(1);
      expect(first.link).toContain("#k=");
      const second = await machine.save({ stop: true });
      expect(second.seq).toBe(2);
      expect(second.uploadedBytes).toBeLessThan(first.uploadedBytes);
      const manifest = await jaunt.manifest(machine.id, "latest");
      expect(manifest.memory.chunks.length).toBeLessThan(manifest.memory.bytes / 65536);
      expect(manifest.disks[0].overlay.chunks.length).toBeGreaterThan(0);
      const stored = env.manifests.get(machine.id + "/2")!;
      expect(Object.keys(stored).sort()).toEqual(["ciphertext", "format", "iv", "machineId", "parent", "seq", "unkernel"].sort());
      expect(stored.format).toBe("jaunt/2");
      expect(JSON.stringify(stored)).not.toContain(manifest.memory.chunks[0][1]);
      const downloads = env.stats.gets;
      const browser = new Jaunt({
        apiUrl: env.apiUrl, token: env.token, codec: nodeCodec, createKernel, kernel,
        fetch(this: unknown, input, init) {
          if (this !== globalThis) throw new TypeError("Can only call Window.fetch on instances of Window");
          return globalThis.fetch(input, init);
        },
      });
      restored = await browser.resumeMachine(second.link);
      expect(env.stats.gets - downloads).toBe(new Set(manifest.packs!.map(([, pack]) => pack)).size);
      await proof(restored, before);
      expect((await restored.save()).seq).toBe(3);
    } finally { await restored?.stop(); await machine.stop(); }
  }, 50_000);

  it("preserves the source and never publishes a manifest when chunk upload fails", async () => {
    const { machine, before, shell } = await running("fail upload");
    env.stats.failAfter = env.stats.puts;
    try {
      await expect(machine.save()).rejects.toThrow();
      expect((await machine.status()).seq).toBeNull();
      await shell.write("sourcelive\n");
      expect(await readUntil(shell, /resumed-\d+-[\da-f-]{36}-restored-file-sourcelive/))
        .toBe(before.replace("READY ", "resumed-").replace(" ", "-") + "-restored-file-sourcelive");
    } finally { env.stats.failAfter = Infinity; await machine.stop(); }
  }, 30_000);

  it("lets exactly one client take a lease and denies other owners", async () => {
    const { machine } = await running("lease");
    try {
      const saved = await machine.save({ stop: true });
      const results = await Promise.allSettled([
        jaunt.takeLease(machine.id, { seq: saved.seq }), jaunt.takeLease(machine.id, { seq: saved.seq }),
      ]);
      const successful = results.filter((result) => result.status === "fulfilled");
      expect(successful).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({ status: 409 });
      await jaunt.release(machine.id, successful[0].value);
      const other = new Jaunt({ apiUrl: env.apiUrl, token: env.otherToken });
      await expect(other.resumeMachine(saved.link)).rejects.toMatchObject({ status: 404 });
    } finally { await machine.stop(); }
  }, 30_000);

  it("authenticates the manifest and detects a damaged stored chunk", async () => {
    const { machine } = await running("integrity");
    try {
      const saved = await machine.save({ stop: true });
      const manifest = await jaunt.manifest(machine.id, "latest");
      const sealed = env.manifests.get(machine.id + "/1")!;
      const codec = await ChunkCodec.create(nodeCodec, machine.key);
      if (sealed.format !== "jaunt/2") throw new Error("Expected an encrypted manifest");
      await expect(codec.open({ ...sealed, unkernel: { ...sealed.unkernel, fingerprint: "changed" } }))
        .rejects.toThrow("authentication failed");
      const [, id] = manifest.packs![0];
      const name = machine.id + "/" + id;
      const encrypted = env.chunks.get(name)!;
      env.chunks.set(name, Buffer.from(encrypted));
      env.chunks.get(name)![15] ^= 1;
      await expect(jaunt.resumeMachine(saved.link)).rejects.toThrow();
      expect((await machine.status()).location).toBe("saved");
      env.chunks.set(name, encrypted);
    } finally { await machine.stop(); }
  }, 30_000);

  it("isolates identical plaintext between machine keys and restores both", async () => {
    const sources = [await running("key A"), await running("key B")];
    const restored = [];
    try {
      const saves = await Promise.all(sources.map(({ machine }) => machine.save({ stop: true })));
      const [a, b] = await Promise.all(sources.map(({ machine }) => jaunt.manifest(machine.id, "latest")));
      const second = new Set(b.packs!.map(([hash]) => hash));
      expect(a.packs!.some(([hash]) => second.has(hash))).toBe(true);
      expect(a.packs![0][1]).not.toBe(b.packs![0][1]);
      for (const [index, saved] of saves.entries()) {
        const machine = await jaunt.resumeMachine(saved.link);
        restored.push(machine);
        await proof(machine, sources[index].before);
      }
    } finally { await Promise.all([...restored, ...sources.map(({ machine }) => machine)].map((machine) => machine.stop())); }
  }, 50_000);

  it("restores a legacy manifest with individual chunk objects", async () => {
    const { machine, before } = await running("legacy checkpoint");
    let restored;
    try {
      const saved = await machine.save({ stop: true });
      const manifest = await jaunt.manifest(machine.id, "latest");
      for (const [hash, pack, offset, length] of manifest.packs!) {
        env.chunks.set(machine.id + "/" + hash, env.chunks.get(machine.id + "/" + pack)!.subarray(offset, offset + length));
      }
      delete manifest.packs;
      manifest.tag = await (await ChunkCodec.create(nodeCodec, machine.key)).tag(manifest);
      await env.db.sql`
        UPDATE jaunt_manifests SET manifest=${env.db.sql.json(manifest)} WHERE machine_id=${machine.id} AND seq=1
      `;
      restored = await jaunt.resumeMachine(saved.link);
      await proof(restored, before);
      expect((await restored.save({ stop: true })).uploadedObjects).toBe(1);
      expect(env.manifests.get(machine.id + "/2")?.format).toBe("jaunt/2");
    } finally { await restored?.stop(); await machine.stop(); }
  }, 45_000);

  it("fences an expired browser lease until the old tab stops or its owner confirms recovery", async () => {
    const browser = new Jaunt({ apiUrl: env.apiUrl, token: env.token, browserLease: true });
    const { id } = await jaunt.api.request<{ id: string }>("/v1/machines", { name: "browser lease", encrypted: true });
    const lease = await browser.takeLease(id, { seq: null });
    await expect(browser.recoverBrowserLease(id, { previousTabClosed: true })).rejects.toMatchObject({ status: 409 });
    await env.db.sql`UPDATE jaunt_machines SET expires_at=now() - interval '1 second' WHERE id=${id}`;
    await expect(jaunt.takeLease(id, { seq: null })).rejects.toThrow("Previous browser lease expired");
    await expect(browser.takeLease(id, { leaseId: lease.leaseId })).rejects.toMatchObject({ status: 409 });
    expect(await jaunt.connect(id).status()).toMatchObject({ browserLeaseExpired: true, leaseHolder: "browser" });
    await browser.recoverBrowserLease(id, { previousTabClosed: true });
    const active = await jaunt.takeLease(id, { seq: null });
    await browser.release(id, lease);
    await expect(jaunt.takeLease(id, { seq: null })).rejects.toMatchObject({ status: 409 });
    await jaunt.release(id, active);
  });

  it("fences a browser guest on an observed page freeze", () => {
    const lifecycle = Object.assign(new EventTarget(), { defaultView: new EventTarget() });
    vi.stubGlobal("document", lifecycle);
    try {
      const browser = new Jaunt({ apiUrl: env.apiUrl, token: env.token });
      const lost = vi.fn();
      const guard = browser.connect("m_" + "0".repeat(32)).guard({
        leaseId: "test", expiresAt: new Date(Date.now() + 30_000).toISOString(),
      }, lost);
      lifecycle.dispatchEvent(new Event("freeze"));
      lifecycle.defaultView.dispatchEvent(new Event("pagehide"));
      expect(guard.lost).toBe(true);
      expect(lost).toHaveBeenCalledTimes(1);
      expect(lost).toHaveBeenCalledWith("browser-freeze");
    } finally { vi.unstubAllGlobals(); }
  });

  it("protects new and in-flight packs from the collector", async () => {
    const { id } = await jaunt.api.request<{ id: string }>("/v1/machines", { name: "gc", encrypted: true });
    const lease = await jaunt.takeLease(id, { seq: null });
    const older = "p_" + "a".repeat(64);
    const younger = "p_" + "b".repeat(64);
    await expect(jaunt.api.urls("missing", id, [older])).rejects.toMatchObject({ status: 400 });
    await jaunt.api.urls("missing", id, [older, younger], undefined, lease.leaseId);
    env.chunks.set(id + "/" + older, Buffer.from("old"));
    env.chunks.set(id + "/" + younger, Buffer.from("new"));
    await env.db.sql`UPDATE jaunt_chunks SET touched_at=now() - interval '2 hours' WHERE machine_id=${id} AND hash=${older}`;
    await env.db.collect(env.storage, 30);
    expect(env.chunks.has(id + "/" + older)).toBe(true);
    await jaunt.release(id, lease);
    await env.db.collect(env.storage, 30);
    expect(env.chunks.has(id + "/" + older)).toBe(false);
    expect(env.chunks.has(id + "/" + younger)).toBe(true);
  });

  it("pushes to a worker host and pulls the same shell back", async () => {
    const host = await connectAgent({ id: "host-1", token: env.hostToken, apiUrl: env.apiUrl, region: "eu" });
    const { machine, before } = await running("handoff");
    const target = jaunt.connect(machine.link);
    try {
      await expect.poll(() => env.app.inject({
        method: "POST", url: "/v1/machines/" + machine.id + "/run", headers: { authorization: "Bearer " + env.token },
        payload: { phase: "prepare", region: "eu" },
      }).then((response) => response.statusCode), { timeout: 5000 }).toBe(200);
      const moved = await machine.moveToCloud({ region: "eu" });
      expect(moved.hostId).toBe("host-1");
      expect((await machine.status()).location).toBe("cloud");
      expect(machine.kernel).toBeUndefined();
      await cloudProof(moved.attachUrl, before.replace("READY ", "resumed-").replace(" ", "-") + "-restored-file-cloudproof");
      await expect(target.bringBack({ createKernel: async () => { throw new Error("Destination boot failed"); } }))
        .rejects.toThrow("Destination boot failed");
      expect((await machine.status()).location).toBe("cloud");
      await target.bringBack();
      expect((await target.status()).location).toBe("local");
      await proof(target, before);
    } finally { await target.stop(); await machine.stop(); await host.close(); }
  }, 75_000);

  it("resumes the local source after the destination rejects a restore", async () => {
    const host = await connectAgent({ id: "host-1", token: env.hostToken, apiUrl: env.apiUrl, region: "eu" });
    const { machine, before, shell } = await running("failed handoff", true);
    try {
      await expect.poll(() => env.app.inject({
        method: "POST", url: "/v1/machines/" + machine.id + "/run", headers: { authorization: "Bearer " + env.token },
        payload: { phase: "prepare", region: "eu" },
      }).then((response) => response.statusCode), { timeout: 5000 }).toBe(200);
      await expect(machine.moveToCloud({ region: "eu" })).rejects.toThrow("Cloud restore failed");
      expect(await machine.status()).toMatchObject({ location: "local", seq: 1 });
      await shell.write("rollback\n");
      expect(await readUntil(shell, /resumed-\d+-[\da-f-]{36}-restored-file-rollback/))
        .toBe(before.replace("READY ", "resumed-").replace(" ", "-") + "-restored-file-rollback");
    } finally { await machine.stop(); await host.close(); }
  }, 50_000);

  it("runs a checkpoint on an older installed build and keeps that build after pull", async () => {
    const version = "0.3.0-261129-61519ce";
    const directory = await mkdtemp(join(tmpdir(), "jaunt-runtimes-"));
    const packageRoot = dirname(dirname(fileURLToPath(import.meta.resolve("unkernel-older"))));
    const modules = join(directory, version, "node_modules");
    await mkdir(modules, { recursive: true });
    await symlink(packageRoot, join(modules, "unkernel"), "dir");
    const loader = nodeRuntimeLoader(directory);
    const older = await loader(version);
    expect(await loader(version)).toBe(older);
    expect((await loader("0.3.0-261130-3ef745b")).kernel).not.toBe(older.kernel);
    const host = await connectAgent({ id: "host-1", token: env.hostToken, apiUrl: env.apiUrl, region: "eu", runtimeDir: directory });
    const { machine, before } = await running("older runtime", false, older);
    const destination = new Jaunt({ apiUrl: env.apiUrl, token: env.token, codec: nodeCodec, loadRuntime: loader });
    const target = destination.connect(machine.link);
    try {
      await expect.poll(() => env.app.inject({
        method: "POST", url: "/v1/machines/" + machine.id + "/run", headers: { authorization: "Bearer " + env.token },
        payload: { phase: "prepare", region: "eu" },
      }).then((response) => response.statusCode), { timeout: 5000 }).toBe(200);
      const moved = await machine.moveToCloud({ region: "eu" });
      await cloudProof(moved.attachUrl, before.replace("READY ", "resumed-").replace(" ", "-") + "-restored-file-cloudproof");
      await target.bringBack();
      await proof(target, before);
      await target.save({ stop: true });
      expect((await destination.manifest(machine.link, "latest")).unkernel.version).toBe(version);
    } finally {
      await target.stop(); await machine.stop(); await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 65_000);

  it("fetches only touched base ranges and checks their digests", async () => {
    const image = new Uint8Array(2 ** 20 + 4096);
    image[2 ** 20 + 7] = 123;
    const ranges: string[] = [];
    let corrupt = false;
    const fetcher: typeof fetch = async (_url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (!range) return new Response(image);
      ranges.push(range);
      const [, start, end] = range.match(/^bytes=(\d+)-(\d+)$/)!;
      const bytes = image.slice(Number(start), Number(end) + 1);
      if (corrupt) bytes[0] ^= 1;
      return new Response(bytes, { status: 206 });
    };
    const ref = await describeImage("https://images.example/image", fetcher);
    const disk = await fetchDistroImage(ref, fetcher);
    const target = new Uint8Array(8);
    await disk.read(2 ** 20, [target]);
    expect(target[7]).toBe(123);
    expect(ranges).toEqual(["bytes=1048576-1052671"]);
    corrupt = true;
    const fresh = await fetchDistroImage(ref, fetcher);
    await expect(fresh.read(0, [target])).rejects.toThrow("integrity");
  });

  it("uses compatible zstd frames in both runtimes", async () => {
    const wasm = wasmCodec();
    const bytes = new TextEncoder().encode("a zstd chunk ".repeat(3100));
    const nativeEncoded = await nodeCodec.compress(bytes);
    const wasmEncoded = await wasm.compress(bytes);
    expect(await wasm.decompress(nativeEncoded, bytes.length)).toEqual(bytes);
    expect(await nodeCodec.decompress(wasmEncoded, bytes.length)).toEqual(bytes);
  });
});
