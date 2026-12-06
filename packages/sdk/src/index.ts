import { LEASE_MS, RENEW_MS, labelSchema, objectIds, shareIdSchema, storedManifestSchema } from "@jauntsh/shared";
import type { CheckpointInfo, HttpBaseRef, Lease, MachineStatus, Manifest, Progress } from "@jauntsh/shared";
import type { CreateKernelOptions, KernelHandle, KernelSnapshot, SnapshotOptions } from "unkernel";
import { downloadCheckpoint, uploadCheckpoint } from "./checkpoint.js";
import { ChunkCodec, keyBytes, newKey, wasmCodec, wrapKey } from "./codec.js";
import type { Codec } from "./codec.js";
import { CheckpointDisk, fetchDistroImage } from "./disk.js";
import { Api, ApiError } from "./transport.js";
import { bundledRuntime } from "./runtime.js";
import type { RestoreRuntime, SnapshotRuntime } from "./runtime.js";
import type { CheckpointSource } from "./packs.js";
import { restoreNetwork } from "./network.js";

export { CheckpointDisk, describeImage, fetchDistroImage } from "./disk.js";
export { makeHostKey, unwrapKey, wasmCodec } from "./codec.js";
export { ApiError } from "./transport.js";
export { isPublicAddress, macAddress, offlineBackend, publicOnly, restoreNetwork } from "./network.js";
export type { NetworkAccess } from "./network.js";
export type { CheckpointInfo, Codec, Progress };
export type { RestoreRuntime, SnapshotRuntime };

type KernelFactory = (options: CreateKernelOptions) => Promise<KernelHandle>;
type SignalOptions = { signal?: AbortSignal };
type SaveOptions = SignalOptions & { onProgress?: (progress: Progress) => void; stop?: boolean; label?: string };
type CheckpointSelection = { seq?: number; label?: string };
type RollbackOptions = RestoreOptions & ({ seq: number; label?: never } | { label: string; seq?: never });
type SaveResult = { link: string; seq: number; uploadedBytes: number; uploadedObjects: number; ms: number };
export type RestoreContext = { shared: boolean };
export type RestoreOptions = SignalOptions & {
  createKernel?: KernelFactory;
  kernel?: WebAssembly.Module;
  kernelOptions?: CreateKernelOptions | ((snapshot: KernelSnapshot, context: RestoreContext) => CreateKernelOptions);
  key?: string;
  maxBytes?: number;
  validateCheckpoint?: (manifest: Manifest) => void;
  onProgress?: (progress: Progress) => void;
  reconnect?: (kernel: KernelHandle) => Promise<void>;
};
type JauntOptions = {
  apiUrl: string;
  token: string;
  linkUrl?: string;
  fetch?: typeof fetch;
  assetFetch?: typeof fetch;
  codec?: Codec;
  wasmUrl?: string;
  noEncrypt?: boolean;
  browserLease?: boolean;
  loadRuntime?: (version: string) => Promise<RestoreRuntime>;
  revokedRuntimes?: readonly string[];
  beforeSave?: (kernel: KernelHandle) => Promise<void>;
} & Pick<RestoreOptions, "createKernel" | "kernel" | "kernelOptions" | "reconnect">;
type Source = { kernel: KernelHandle; disks: CheckpointDisk[]; runtime: SnapshotRuntime; distro?: HttpBaseRef; ttys?: KernelSnapshot["ttys"] };
const pathFor = (id: string) => "/v1/machines/" + id;
const DEFAULT_RESTORE_TIMEOUT = 120_000;
const LEASE_MARGIN_MS = 1500;
const SNAPSHOT_BUSY_ERROR = "snapshot: errno 16,";

function operationSignal(signal?: AbortSignal, timeout = DEFAULT_RESTORE_TIMEOUT): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
}

function reference(value: string) {
  if (value.startsWith("m_")) return { id: value, key: undefined };
  const url = new URL(value);
  const id = url.pathname.match(/^\/m\/(m_[a-f0-9]{32})\/?$/)?.[1];
  if (!id) throw new Error("Expected a Jaunt machine link or ID");
  return { id, key: new URLSearchParams(url.hash.slice(1)).get("k") ?? undefined };
}

export class Jaunt {
  readonly api: Api;
  readonly codec: Codec;
  readonly browserLease: boolean;
  private readonly machines = new WeakMap<KernelHandle, Machine>();
  private readonly keys = new Map<string, string>();
  private revocations?: Promise<Set<string>>;
  constructor(readonly options: JauntOptions) {
    this.api = new Api(options.apiUrl, options.token, options.fetch);
    this.codec = options.codec ?? wasmCodec(options.wasmUrl);
    this.browserLease = typeof document !== "undefined" || options.browserLease === true;
  }

  async attach(kernel: KernelHandle, options: SignalOptions & {
    name: string; disks?: CheckpointDisk[]; distro?: HttpBaseRef; ttys?: KernelSnapshot["ttys"]; runtime?: SnapshotRuntime;
  }): Promise<Machine> {
    const key = this.options.noEncrypt ? undefined : newKey();
    const { id } = await this.api.request<{ id: string }>("/v1/machines", {
      name: options.name, encrypted: key !== undefined,
    }, options.signal);
    const lease = await this.takeLease(id, { seq: null }, options.signal);
    const machine = new Machine(this, id, key);
    this.adopt(machine, {
      kernel, disks: options.disks ?? [], distro: options.distro, ttys: options.ttys, runtime: options.runtime ?? bundledRuntime,
    }, lease);
    return machine;
  }

  connect(linkOrId: string, key?: string): Machine {
    const parsed = reference(linkOrId);
    return new Machine(this, parsed.id, key ?? parsed.key);
  }

  async resume(linkOrId: string, options: RestoreOptions = {}): Promise<KernelHandle> {
    return (await this.resumeMachine(linkOrId, options)).kernel!;
  }

  async resumeMachine(linkOrId: string, options: RestoreOptions = {}): Promise<Machine> {
    const machine = this.connect(linkOrId, options.key);
    const manifest = await this.manifest(machine.id, "latest", options.signal, machine.key);
    await this.checkKey(machine, manifest);
    options.validateCheckpoint?.(manifest);
    const lease = await this.takeLease(machine.id, { seq: manifest.seq }, options.signal);
    await this.restore(machine, manifest, lease, options);
    return machine;
  }

  async resumeLease(id: string, seq: number, lease: Lease, options: RestoreOptions = {}): Promise<Machine> {
    const machine = this.connect(id, options.key);
    const manifest = await this.manifest(id, seq, options.signal, machine.key);
    // The scheduler settles a delegated lease after the host replies.
    await this.restore(machine, manifest, lease, options, false);
    return machine;
  }

  machine(kernel: KernelHandle) { return this.machines.get(kernel); }
  list(options: SignalOptions = {}) { return this.api.request<MachineStatus[]>("/v1/machines", undefined, options.signal); }
  delete(id: string, options: SignalOptions = {}) { return this.api.request<void>(pathFor(id), undefined, options.signal, "DELETE"); }

  createBrowserSession(id: string, options: SignalOptions & { save?: boolean } = {}) {
    return this.api.request<{ token: string; expiresAt: string }>(pathFor(id) + "/browser-session", { save: options.save === true }, options.signal);
  }

  revokedRuntimes(signal?: AbortSignal): Promise<Set<string>> {
    const pending = this.revocations ??= this.api.request<{ revoked?: string[] }>("/v1/runtimes", undefined, signal).then(
      ({ revoked }) => new Set([...revoked ?? [], ...this.options.revokedRuntimes ?? []]),
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return new Set(this.options.revokedRuntimes);
        throw error;
      },
    );
    pending.catch(() => { if (this.revocations === pending) this.revocations = undefined; });
    return pending;
  }

  async manifest(linkOrId: string, seq: number | "latest", signal?: AbortSignal, key?: string) {
    const { id, key: fragment } = reference(linkOrId);
    const stored = storedManifestSchema.parse(await this.api.request(pathFor(id) + "/manifests/" + seq, undefined, signal));
    if (stored.machineId !== id || (typeof seq === "number" && stored.seq !== seq)) throw new Error("Checkpoint response identity mismatch");
    const encrypted = stored.format === "jaunt/2" || stored.encryption.alg !== "none";
    const secret = key ?? fragment ?? this.keys.get(id);
    if (encrypted && !secret) throw new Error("Use the full Jaunt link or supply the machine key");
    const codec = await ChunkCodec.create(this.codec, encrypted ? secret : undefined);
    return codec.open(stored);
  }

  takeLease(id: string, body: { seq: number | null } | { leaseId: string; recover?: boolean }, signal?: AbortSignal) {
    return this.api.request<Lease>(
      pathFor(id) + "/lease", "seq" in body ? { ...body, browser: this.browserLease } : body, operationSignal(signal, 7000),
    );
  }

  release(id: string, lease: Lease) {
    return this.api.request<void>(
      pathFor(id) + "/lease/" + lease.leaseId, undefined, AbortSignal.timeout(7000), "DELETE", this.browserLease,
    );
  }

  recoverBrowserLease(id: string, options: SignalOptions & { previousTabClosed: true }) {
    if (options.previousTabClosed !== true) throw new Error("Confirm the old browser guest is closed first");
    return this.api.request<void>(pathFor(id) + "/lease/recover-browser", { previousTabClosed: true }, options.signal);
  }

  private async checkKey(machine: Machine, manifest: Manifest) {
    if (manifest.encryption.alg !== "none" && !machine.key) throw new Error("Use the full Jaunt link or supply the machine key");
    const codec = await ChunkCodec.create(this.codec, manifest.encryption.alg === "none" ? undefined : machine.key);
    await codec.verify(manifest);
    return codec;
  }

  async openShare(link: string, options: RestoreOptions = {}) {
    const url = new URL(link);
    const id = shareIdSchema.parse(url.pathname.match(/^\/s\/([^/]+)\/?$/)?.[1]);
    const fields = new URLSearchParams(url.hash.slice(1));
    const grant = fields.get("g");
    const key = fields.get("k");
    if (!grant || !key) throw new Error("Use the full Jaunt share link");
    const signal = operationSignal(options.signal);
    const access = new Api(this.options.apiUrl, grant, this.options.fetch);
    const endpoint = "/v1/shares/" + id;
    const stored = storedManifestSchema.parse(await access.request(endpoint, undefined, signal));
    const codec = await ChunkCodec.create(this.codec, key);
    const manifest = await codec.open(stored);
    options.validateCheckpoint?.(manifest);
    const source = await this.loadGuest({
      manifest, codec, options, signal, shared: true,
      api: {
        fetcher: access.fetcher,
        urls: (_operation, _id, hashes, signal) => access.request(endpoint + "/urls", { hashes }, signal),
      },
    });
    return { kernel: source.kernel, ttys: source.ttys ?? [], seq: manifest.seq };
  }

  async loadGuest({ manifest, codec, options, signal, api = this.api, shared = false, beforeBoot, onSpawn }: {
    manifest: Manifest; codec: ChunkCodec; options: RestoreOptions; signal: AbortSignal; api?: CheckpointSource;
    shared?: boolean; beforeBoot?: () => Promise<void>; onSpawn?: (vm: KernelHandle) => void;
  }): Promise<Source> {
    const version = manifest.unkernel.version;
    const revoked = await this.revokedRuntimes(signal);
    if (revoked.has(version) || revoked.has(manifest.unkernel.fingerprint)) throw new Error("The unkernel runtime " + version + " this checkpoint needs has been revoked");
    const runtime = this.options.loadRuntime ? await this.options.loadRuntime(version) : bundledRuntime as RestoreRuntime;
    if (runtime.version !== version) throw new Error("Checkpoint requires unkernel " + version);
    const factory = options.createKernel ?? runtime.createKernel ?? this.options.createKernel;
    if (!factory) throw new Error("Provide an unkernel createKernel factory to restore");
    const kernel = runtime.kernel ?? options.kernel ?? this.options.kernel;
    const report = options.onProgress ?? (() => undefined);
    const { snapshot, disks } = await downloadCheckpoint({
      api, codec, manifest, kernel, assetFetch: this.options.assetFetch, report, signal, runtime, maxBytes: options.maxBytes,
    });
    const configured = options.kernelOptions ?? this.options.kernelOptions;
    const chosen = typeof configured === "function" ? configured(snapshot, { shared }) : configured;
    const boot = chosen?.net === undefined ? { ...chosen, ...restoreNetwork(snapshot, "off") } : chosen;
    const distro = manifest.distro && await fetchDistroImage(manifest.distro, this.options.assetFetch, signal);
    signal.throwIfAborted();
    await beforeBoot?.();
    report({ phase: "restore", bytesDone: 0, bytesTotal: snapshot.memory.length });
    const startup = new AbortController();
    const cancelStartup = () => startup.abort(signal.reason);
    signal.addEventListener("abort", cancelStartup, { once: true });
    let vm: KernelHandle | undefined;
    try {
      signal.throwIfAborted();
      vm = await factory({
        ...boot, ...(kernel ? { kernel } : {}), restore: snapshot, cpus: manifest.unkernel.cpus,
        distro, disks: disks.map(({ device }) => device), signal: startup.signal,
      });
      onSpawn?.(vm);
      signal.throwIfAborted();
      await (options.reconnect ?? this.options.reconnect)?.(vm);
      signal.throwIfAborted();
      report({ phase: "restore", bytesDone: snapshot.memory.length, bytesTotal: snapshot.memory.length });
      return { kernel: vm, disks, distro: manifest.distro, ttys: snapshot.ttys, runtime };
    } catch (error) {
      await vm?.stop();
      throw error;
    } finally { signal.removeEventListener("abort", cancelStartup); }
  }

  adopt(machine: Machine, source: Source, lease: Lease) {
    machine.bind(source, lease);
    if (machine.key) this.keys.set(machine.id, machine.key);
    this.machines.set(source.kernel, machine);
  }

  async restore(machine: Machine, manifest: Manifest, lease: Lease, options: RestoreOptions, releaseOnFailure = true) {
    const signal = operationSignal(options.signal);
    let vm: KernelHandle | undefined;
    const guard = machine.guard(lease, () => vm?.stop());
    try {
      const codec = await this.checkKey(machine, manifest);
      let active = lease;
      const source = await this.loadGuest({
        manifest, codec, options, signal,
        beforeBoot: async () => {
          if (guard.lost) throw new Error("Machine lease expired during download");
          active = await this.takeLease(machine.id, { leaseId: lease.leaseId }, signal);
        },
        onSpawn: (kernel) => { vm = kernel; if (guard.lost) throw new Error("Machine lease expired during restore"); },
      });
      if (guard.lost) throw new Error("Machine lease expired during reconnect");
      guard.stop();
      this.adopt(machine, source, active);
    } catch (error) {
      vm?.stop();
      if (vm) await vm.exited.catch(() => undefined);
      if (releaseOnFailure) await this.release(machine.id, lease).catch(() => undefined);
      throw error;
    } finally { guard.stop(); }
  }
}

export class Machine extends EventTarget {
  private source?: Source;
  private lease?: Lease;
  private monitor?: ReturnType<Machine["guard"]>;
  private releasing?: Promise<unknown>;
  private busy = false;
  private transferring = false;

  constructor(readonly jaunt: Jaunt, readonly id: string, readonly key?: string) {
    super();
    if (key) keyBytes(key);
  }

  get kernel() { return this.source?.kernel; }
  get ttys() { return this.source?.ttys ?? []; }
  get link() {
    const url = new URL("/m/" + this.id, this.jaunt.options.linkUrl ?? this.jaunt.options.apiUrl);
    if (this.key) url.hash = "k=" + this.key;
    return url.href;
  }

  async browserLink(options: SignalOptions & { save?: boolean } = {}) {
    if (!this.key) throw new Error("The machine key is required to create a browser link");
    const save = options.save === true;
    const session = await this.jaunt.createBrowserSession(this.id, { ...options, save });
    const url = new URL(this.link);
    url.hash = new URLSearchParams({ k: this.key, b: session.token, ...(save ? { w: "1" } : {}) }).toString();
    return { link: url.href, expiresAt: session.expiresAt, save };
  }

  get leaseId() { return this.lease?.leaseId; }

  status(options: SignalOptions = {}) {
    return this.jaunt.api.request<MachineStatus>(pathFor(this.id), undefined, options.signal);
  }

  guard(lease: Lease, lost: (reason: string) => void) {
    let closed = false;
    let failure = false;
    let renewing = false;
    let wallDeadline = Date.parse(lease.expiresAt) - LEASE_MARGIN_MS;
    let due = performance.now() + Math.max(0, Math.min(LEASE_MS, wallDeadline - Date.now()));
    const expired = () => performance.now() >= due || Date.now() >= wallDeadline;
    const renew = async () => {
      if (closed || this.transferring || renewing) return;
      if (expired()) return expire("deadline");
      renewing = true;
      const started = performance.now();
      try {
        const fresh = await this.jaunt.takeLease(this.id, { leaseId: lease.leaseId });
        due = started + LEASE_MS - LEASE_MARGIN_MS;
        wallDeadline = Date.parse(fresh.expiresAt) - LEASE_MARGIN_MS;
      } catch (error) {
        if (!this.transferring && (expired() || (error instanceof ApiError && error.status === 409))) expire("renewal");
      } finally { renewing = false; }
    };
    const expire = (reason: string) => {
      if (closed) return;
      failure = true;
      stop();
      lost(reason);
    };
    const lifecycle = this.jaunt.browserLease && typeof document !== "undefined" ? document : undefined;
    const onWake = () => { if (expired()) expire("deadline"); else void renew(); };
    const onFreeze = () => expire("browser-freeze");
    lifecycle?.addEventListener("visibilitychange", onWake);
    lifecycle?.addEventListener("resume", onWake);
    lifecycle?.addEventListener("freeze", onFreeze);
    lifecycle?.defaultView?.addEventListener("pagehide", onFreeze);
    const timer = setInterval(() => { void renew(); }, RENEW_MS);
    const watchdog = setInterval(() => {
      if (!this.transferring && expired()) expire("deadline");
    }, 250);
    for (const handle of [timer, watchdog]) if (typeof handle === "object" && "unref" in handle) handle.unref();
    const stop = () => {
      closed = true;
      clearInterval(timer);
      clearInterval(watchdog);
      lifecycle?.removeEventListener("visibilitychange", onWake);
      lifecycle?.removeEventListener("resume", onWake);
      lifecycle?.removeEventListener("freeze", onFreeze);
      lifecycle?.defaultView?.removeEventListener("pagehide", onFreeze);
    };
    return { stop, get lost() { return failure; } };
  }

  bind(source: Source, lease: Lease) {
    this.monitor?.stop();
    this.source = source;
    this.lease = lease;
    const monitor = this.guard(lease, (reason) => {
      source.kernel.stop();
      this.dispatchEvent(new CustomEvent("lease-lost", { detail: { reason } }));
    });
    this.monitor = monitor;
    this.releasing = source.kernel.exited.finally(() => {
      monitor.stop();
      if (this.source === source) this.source = undefined;
      if (this.lease === lease) this.lease = undefined;
      return this.jaunt.release(this.id, lease).catch(() => undefined);
    }).catch(() => undefined);
  }

  async stop() {
    const vm = this.source?.kernel;
    vm?.stop();
    await vm?.exited;
    await this.releasing;
  }

  async save(options: SaveOptions = {}): Promise<SaveResult> {
    return this.checkpoint(options, async () => options.stop ? "stop" : "continue");
  }

  async checkpoint(options: SaveOptions, decide: (saved: SaveResult, signal: AbortSignal) => Promise<"stop" | "continue">): Promise<SaveResult> {
    if (this.busy || !this.source || !this.lease) throw new Error("A local machine with an active lease is required");
    const label = options.label === undefined ? undefined : labelSchema.parse(options.label);
    this.busy = true;
    const { kernel, disks, distro, runtime } = this.source;
    const lease = this.lease;
    const started = performance.now();
    const signal = operationSignal(options.signal, 180_000);
    const report = (progress: Progress) => {
      options.onProgress?.(progress);
      this.dispatchEvent(new CustomEvent("progress", { detail: progress }));
    };
    let result: SaveResult | undefined;
    let decisionError: unknown;
    try {
      const current = await this.status({ signal });
      const codec = await ChunkCodec.create(this.jaunt.codec, this.key);
      const previous = current.seq === null ? undefined : await this.jaunt.manifest(this.id, current.seq, signal, this.key);
      await this.jaunt.options.beforeSave?.(kernel);
      report({ phase: "snapshot", bytesDone: 0, bytesTotal: 0 });
      let commitStarted = false;
      const capture: SnapshotOptions = {
        commitTimeoutMs: 180_000,
        commit: async (snapshot, aborted) => {
          commitStarted = true;
          const { manifest, uploadedBytes, uploadedObjects } = await uploadCheckpoint({
            api: this.jaunt.api, machineId: this.id, leaseId: lease.leaseId,
            snapshot, disks, distro, codec, parent: current.seq, encrypted: Boolean(this.key),
            report, signal: AbortSignal.any([aborted, signal]), previous, runtime, label,
          });
          result = { link: this.link, seq: manifest.seq, uploadedBytes, uploadedObjects, ms: performance.now() - started };
        },
        hold: async (_snapshot, aborted) => {
          try { return await decide(result!, AbortSignal.any([aborted, signal])); }
          catch (error) { decisionError = error; return "stop"; }
        },
      };
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        try {
          await kernel.snapshot(capture);
          break;
        } catch (error) {
          const guestBusy = error instanceof Error && error.message.startsWith(SNAPSHOT_BUSY_ERROR);
          if (commitStarted || attempt === 3 || !guestBusy) throw error;
          await new Promise<void>((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
        }
      }
      if (decisionError) throw decisionError;
      if (!result) throw new Error("Snapshot ended before publishing a checkpoint");
      if (options.stop) await this.releasing;
      return { ...result, ms: performance.now() - started };
    } catch (error) {
      this.dispatchEvent(new CustomEvent("error", { detail: error }));
      throw error;
    } finally { this.busy = false; }
  }

  checkpoints(options: SignalOptions & { label?: string } = {}) {
    const query = options.label === undefined ? "" : "?" + new URLSearchParams({ label: labelSchema.parse(options.label) });
    return this.jaunt.api.request<CheckpointInfo[]>(pathFor(this.id) + "/checkpoints" + query, undefined, options.signal);
  }

  private async select(selection: CheckpointSelection, signal?: AbortSignal): Promise<number | "latest"> {
    if (selection.label === undefined) return selection.seq ?? "latest";
    if (selection.seq !== undefined) throw new Error("Choose a checkpoint by label or sequence");
    const [checkpoint] = await this.checkpoints({ label: selection.label, signal });
    if (!checkpoint) throw new Error("Checkpoint label not found");
    return checkpoint.seq;
  }

  async rollback(options: RollbackOptions): Promise<{ seq: number; rolledBackFrom: number }> {
    if (this.busy) throw new Error("A machine operation is already in progress");
    this.busy = true;
    try {
      const signal = operationSignal(options.signal);
      const selected = await this.select(options, signal);
      const manifest = await this.jaunt.manifest(this.id, selected, signal, this.key);
      options.validateCheckpoint?.(manifest);
      const current = await this.status({ signal });
      if (current.seq === null) throw new Error("Machine has no checkpoint");
      const head = current.seq;
      const original = this.source;
      const originalLease = this.lease;
      const lease = originalLease ?? await this.jaunt.takeLease(this.id, { seq: head }, signal);
      const apply = (signal: AbortSignal) => this.restoreHistorical(manifest, head, lease, options, signal);
      if (!original) {
        try { return await apply(signal); }
        catch (error) { await this.jaunt.release(this.id, lease).catch(() => undefined); throw error; }
      }
      let result: Awaited<ReturnType<typeof apply>> | undefined;
      let failure: unknown;
      const capture: SnapshotOptions = {
        commit: () => undefined, dropCaches: false, commitTimeoutMs: 150_000,
        hold: async (_snapshot, aborted) => {
          try { result = await apply(AbortSignal.any([signal, aborted])); return "stop"; }
          catch (error) {
            failure = error;
            try { await this.jaunt.takeLease(this.id, { leaseId: lease.leaseId }); return "continue"; }
            catch { return "stop"; }
          }
        },
      };
      await original.kernel.snapshot(capture);
      if (!result) throw failure ?? new Error("Rollback did not publish a checkpoint");
      return result;
    } finally { this.busy = false; }
  }

  private async restoreHistorical(manifest: Manifest, head: number, lease: Lease, options: RestoreOptions, signal: AbortSignal) {
    const codec = await ChunkCodec.create(this.jaunt.codec, this.key);
    let vm: KernelHandle | undefined;
    const guard = this.guard(lease, () => { void vm?.stop(); });
    const assertLease = () => { if (guard.lost) throw new Error("Machine lease expired during rollback"); };
    try {
      const source = await this.jaunt.loadGuest({
        manifest, codec, options, signal,
        beforeBoot: async () => { assertLease(); await this.jaunt.takeLease(this.id, { leaseId: lease.leaseId }, signal); },
        onSpawn: (kernel) => { vm = kernel; assertLease(); },
      });
      const seq = head + 1;
      const candidate = { ...manifest, seq, parent: head, createdAt: new Date().toISOString(), tag: undefined } satisfies Manifest;
      const restored = { ...candidate, tag: await codec.tag(candidate) };
      const stored = restored.packs ? await codec.seal(restored) : restored;
      const nextLeaseId = crypto.randomUUID();
      assertLease();
      await this.jaunt.takeLease(this.id, { leaseId: lease.leaseId }, signal);
      guard.stop();
      let next: Lease;
      try {
        const reply = await this.jaunt.api.request<{ lease: Lease }>(pathFor(this.id) + "/manifests", {
          manifest: stored, leaseId: lease.leaseId, objects: objectIds(restored), rollback: { fromSeq: manifest.seq, nextLeaseId },
        }, operationSignal(signal, 7000));
        next = reply.lease;
        if (next?.leaseId !== nextLeaseId) throw new Error("Rollback response did not confirm the new lease");
        if (Date.parse(next.expiresAt) - Date.now() <= LEASE_MARGIN_MS) throw new Error("Rollback lease expired during publication");
      } catch (error) {
        const recovered = await this.jaunt.takeLease(this.id, { leaseId: nextLeaseId }).catch(() => undefined);
        if (!recovered) throw error;
        next = recovered;
      }
      this.jaunt.adopt(this, source, next);
      vm = undefined;
      return { seq, rolledBackFrom: manifest.seq };
    } finally { guard.stop(); await vm?.stop(); }
  }

  async share(options: CheckpointSelection & SignalOptions & { expiresInMs?: number } = {}) {
    if (!this.key) throw new Error("The machine key is required to share a checkpoint");
    const seq = await this.select(options, options.signal);
    const { id, seq: sharedSeq, grant, expiresAt } = await this.jaunt.api.request<{ id: string; seq: number; grant: string; expiresAt: string }>(
      pathFor(this.id) + "/shares", { seq, expiresInMs: options.expiresInMs ?? 7 * 86_400_000 }, options.signal,
    );
    const url = new URL("/s/" + id, this.jaunt.options.linkUrl ?? this.jaunt.options.apiUrl);
    url.hash = new URLSearchParams({ k: this.key, g: grant }).toString();
    return { id, link: url.href, seq: sharedSeq, expiresAt };
  }

  revokeShare(shareId: string, options: SignalOptions = {}) {
    return this.jaunt.api.request<void>(pathFor(this.id) + "/shares/" + shareIdSchema.parse(shareId), undefined, options.signal, "DELETE");
  }

  async holdTransfer<T>(transfer: () => Promise<T>): Promise<{ decision: "stop" | "continue"; result?: T; error?: unknown }> {
    this.transferring = true;
    const lease = this.lease;
    const source = this.source;
    try {
      return { decision: "stop", result: await transfer() };
    } catch (error) {
      if (!source || !lease) return { decision: "stop", error };
      // The source can resume only after the coordinator grants it a fresh lease.
      try {
        const renewed = await this.jaunt.takeLease(this.id, { leaseId: lease.leaseId, recover: true });
        this.bind(source, renewed);
        return { decision: "continue", error };
      } catch {
        return { decision: "stop", error };
      }
    } finally { this.transferring = false; }
  }

  async moveToCloud(options: SaveOptions & { region?: string } = {}) {
    const run = pathFor(this.id) + "/run";
    const target = await this.jaunt.api.request<{ hostId: string; publicKey: string }>(run, {
      phase: "prepare", region: options.region,
    }, options.signal);
    const envelope = this.key && await wrapKey(this.key, target.publicKey, this.id);
    let outcome: Awaited<ReturnType<Machine["holdTransfer"]>> | undefined;
    const saved = await this.checkpoint(options, async ({ seq }, signal) => {
      outcome = await this.holdTransfer(() => this.jaunt.api.request(run, {
        phase: "start", hostId: target.hostId, envelope, seq, leaseId: this.lease?.leaseId,
      }, signal));
      return outcome.decision;
    });
    if (outcome?.error) throw outcome.error;
    this.dispatchEvent(new Event("moved"));
    return { ...saved, hostId: target.hostId, attachUrl: pathFor(this.id) + "/attach" };
  }

  async bringBack(options: RestoreOptions = {}) {
    if (this.kernel) throw new Error("This machine already runs locally");
    const path = pathFor(this.id) + "/return";
    const latest = await this.jaunt.manifest(this.id, "latest", options.signal, this.key);
    const codec = await ChunkCodec.create(this.jaunt.codec, this.key);
    await codec.verify(latest);
    const handoff = await this.jaunt.api.request<{ transferId: string; seq: number; lease: Lease }>(
      path, { phase: "prepare", browser: this.jaunt.browserLease }, options.signal,
    );
    const transfer = { transferId: handoff.transferId, leaseId: handoff.lease.leaseId };
    try {
      const manifest = await this.jaunt.manifest(this.id, handoff.seq, options.signal, this.key);
      await this.jaunt.restore(this, manifest, handoff.lease, options, false);
    } catch (error) {
      await this.jaunt.api.request(path, { phase: "abort", ...transfer }, AbortSignal.timeout(7000)).catch(() => undefined);
      throw error;
    }
    // The local lease fences the cloud guest even if the commit reply is lost.
    await this.jaunt.api.request(path, { phase: "commit", ...transfer }, AbortSignal.timeout(7000)).catch(() => undefined);
    this.dispatchEvent(new Event("moved"));
    return this.kernel!;
  }
}
