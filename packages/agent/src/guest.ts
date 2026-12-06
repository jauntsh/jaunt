import { parentPort, workerData } from "node:worker_threads";
import { lookup as resolve } from "node:dns/promises";
import { wispBackend } from "unkernel/node";
import type { KernelSnapshot, NetBackend, Pty } from "unkernel/node";
import { Jaunt, publicOnly, restoreNetwork } from "@jauntsh/sdk";
import type { RestoreContext } from "@jauntsh/sdk";
import type { Machine } from "@jauntsh/sdk";
import { nodeCodec, nodeRuntimeLoader } from "@jauntsh/sdk/node";
import type { HostMessage, HostOperation } from "@jauntsh/shared";

type Command = HostOperation & { requestId?: string };
const port = parentPort!;
const config = workerData as {
  apiUrl: string; guestWisp?: string; maxEgressBytes?: number; assetOrigins?: string[];
  runtimeDir?: string;
  command: Extract<Command, { kind: "run" }>;
};
const { command } = config;
const streams = new Set<string>();
let machine: Machine | undefined;
let terminal: Pty | undefined;
let settle: { id: string; decide: (decision: "stop" | "continue") => void; done: Promise<unknown> } | undefined;
let output = Buffer.alloc(0);
const send = (message: HostMessage) => port.postMessage(message);
const reply = (requestId?: string, result?: unknown, error?: string) => {
  if (requestId) send({ type: "reply", requestId, result, error });
};

const origins = new Set(config.assetOrigins ?? [
  "https://github.com", "https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com",
]);
const assetFetch: typeof fetch = async (input, init) => {
  let target = new URL(String(input));
  for (let redirects = 0; redirects < 5; redirects++) {
    if (!origins.has(target.origin) || target.username || target.password) throw new Error("Disk image origin is not allowed by the host");
    const response = await fetch(target, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) return response;
    await response.body?.cancel();
    target = new URL(location, target);
  }
  throw new Error("Disk image redirected too many times");
};

async function resolvePublic(name: string) {
  const addresses = await resolve(name, { all: true, family: 4 });
  return addresses.map(({ address }) => address);
}

function network(snapshot: KernelSnapshot, { shared }: RestoreContext) {
  if (!snapshot.devices.network) return {};
  if (!config.guestWisp) throw new Error("A guest Wisp gateway is required for this machine");
  const inner = publicOnly(wispBackend(config.guestWisp, { lookup: resolvePublic }));
  let remaining = config.maxEgressBytes ?? 256 * 2 ** 20;
  const backend: NetBackend = {
    lookup: inner.lookup,
    close: () => inner.close?.(),
    connect(target, events) {
      if (target.port === 25 || remaining <= 0) throw new Error("Guest egress policy denied the connection");
      const connection = inner.connect(target, events);
      return {
        write(bytes) {
          remaining -= bytes.byteLength;
          if (remaining < 0) { connection.destroy(); return; }
          connection.write(bytes);
        },
        end: () => connection.end(),
        destroy: () => connection.destroy(),
        pause: () => connection.pause(),
        resume: () => connection.resume(),
        get buffered() { return connection.buffered; },
      };
    },
  };
  return restoreNetwork(snapshot, shared ? "off" : "full", () => backend);
}

async function openTerminal(restored: Machine) {
  const vm = restored.kernel!;
  const sessionId = restored.ttys[0];
  const shell = sessionId ? await vm.attach(sessionId) : await vm.spawn("sh", [], { detachable: true });
  if (!shell) throw new Error("Machine terminal did not open");
  terminal = shell;
  void (async () => {
    for await (const bytes of shell.output) {
      output = Buffer.concat([output, bytes]).subarray(-48 * 1024);
      if (!streams.size) continue;
      const data = Buffer.from(bytes).toString("base64url");
      for (const streamId of streams) send({ type: "terminal", streamId, data });
    }
  })().catch(() => undefined).finally(() => {
    for (const streamId of streams) send({ type: "terminalClosed", streamId });
    streams.clear();
  });
}

port.once("message", (initial: { kind: "key"; key?: string }) => {
  void (async () => {
    const jaunt = new Jaunt({
      apiUrl: config.apiUrl, token: command.token, codec: nodeCodec,
      loadRuntime: nodeRuntimeLoader(config.runtimeDir), kernelOptions: network, assetFetch,
      beforeSave: async (vm) => {
        const result = await vm.exec("sh", ["-c", "if command -v jaunt-presave >/dev/null; then jaunt-presave; fi"]);
        if (result.exitCode !== 0) throw new Error("jaunt-presave failed in the guest, so nothing was saved");
      },
      reconnect: async (vm) => { await vm.exec("sh", ["-c", "if command -v jaunt-reconnect >/dev/null; then jaunt-reconnect; fi"]); },
    });
    machine = await jaunt.resumeLease(command.machineId, command.seq, command.lease, { key: initial.key });
    const vm = machine.kernel!;
    await openTerminal(machine);
    reply(command.requestId, { restored: true });
    void vm.exited.finally(async () => {
      await settle?.done.catch(() => undefined);
      await new Promise<void>((resolve) => setImmediate(resolve));
      send({ type: "exited", machineId: command.machineId, leaseId: command.lease.leaseId });
    }).catch(() => undefined);
  })().catch(async (error: Error) => {
    await machine?.stop().catch(() => undefined);
    reply(command.requestId, undefined, error.message);
  });
});

async function prepareReturn(source: Machine, transferId: string) {
  if (settle) throw new Error("A return is already in progress");
  const ready = Promise.withResolvers<{ seq: number }>();
  const decision = Promise.withResolvers<"stop" | "continue">();
  const timer = setTimeout(() => decision.resolve("continue"), 156_000);
  const done = source.checkpoint({}, async ({ seq }) => {
    const outcome = await source.holdTransfer(async () => {
      ready.resolve({ seq });
      if (await decision.promise === "continue") throw new Error("Return cancelled");
    });
    return outcome.decision;
  }).finally(() => {
    settle = undefined;
    clearTimeout(timer);
  });
  settle = { id: transferId, decide: decision.resolve, done };
  return Promise.race([
    ready.promise,
    done.then<never>(() => { throw new Error("Source stopped before handing off"); }),
  ]);
}

async function dispatch(source: Machine, value: Command) {
  switch (value.kind) {
    case "save":
      reply(value.requestId, await prepareReturn(source, value.transferId));
      return;
    case "settle": {
      const pending = settle;
      if (pending?.id !== value.transferId) throw new Error("Return is not pending");
      pending.decide(value.decision);
      await pending.done;
      reply(value.requestId, { settled: true });
      return;
    }
    case "attach":
      if (!terminal) throw new Error("Terminal unavailable");
      streams.add(value.streamId);
      if (output.length) send({ type: "terminal", streamId: value.streamId, data: output.toString("base64url") });
      reply(value.requestId, { attached: true });
      return;
    case "terminal":
      if (streams.has(value.streamId)) await terminal?.write(new Uint8Array(Buffer.from(value.data, "base64url")));
      return;
    case "detach":
      streams.delete(value.streamId);
  }
}

port.on("message", (value: Command) => {
  if (!machine || !value || value.machineId !== command.machineId) return;
  void dispatch(machine, value).catch((error: Error) => reply(value.requestId, undefined, error.message));
});
