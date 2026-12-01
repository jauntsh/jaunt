import { Worker } from "node:worker_threads";
import { WebSocket } from "ws";
import { makeHostKey, unwrapKey } from "@jauntsh/sdk";
import type { HostMessage, HostOperation } from "@jauntsh/shared";

type Command = HostOperation & { requestId?: string };
type AgentOptions = {
  apiUrl: string; id: string; token: string; region: string;
  guestWisp?: string; maxRuntimeMs?: number; maxEgressBytes?: number; assetOrigins?: string[];
  runtimeDir?: string;
};
type Current = { machineId: string; leaseId: string; worker: Worker; timeout: NodeJS.Timeout };

export async function connectAgent(options: AgentOptions) {
  const keys = await makeHostKey();
  const url = new URL("/v1/hosts/connect", options.apiUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: {
    authorization: "Bearer " + options.token, "x-jaunt-host": options.id,
  } });
  let current: Current | undefined;
  let closed = false;
  const send = (message: HostMessage) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 2 * 2 ** 20) {
      socket.terminate();
      return;
    }
    socket.send(JSON.stringify(message));
  };
  const reply = (requestId?: string, result?: unknown, error?: string) => {
    if (requestId) send({ type: "reply", requestId, result, error });
  };
  const finish = async (target: Current) => {
    clearTimeout(target.timeout);
    await target.worker.terminate();
    if (current === target) current = undefined;
  };

  async function runGuest(command: Extract<Command, { kind: "run" }>) {
    if (current) throw new Error("Host is already occupied");
    const worker = new Worker(new URL("./guest.js", import.meta.url), {
      workerData: {
        apiUrl: options.apiUrl, guestWisp: options.guestWisp, runtimeDir: options.runtimeDir,
        maxEgressBytes: options.maxEgressBytes, assetOrigins: options.assetOrigins, command,
      },
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    const target: Current = {
      worker, machineId: command.machineId, leaseId: command.lease.leaseId,
      timeout: setTimeout(() => {
        void finish(target).then(() => send({ type: "exited", machineId: target.machineId, leaseId: target.leaseId }));
      }, options.maxRuntimeMs ?? 7_200_000),
    };
    current = target;
    let restored = false;
    worker.on("message", (message: HostMessage) => {
      if (message.type === "reply" && message.requestId === command.requestId && !message.error) restored = true;
      send(message);
      if (message.type === "exited") void finish(target);
    });
    worker.on("error", (error) => reply(command.requestId, undefined, error.message));
    worker.on("exit", () => {
      if (current !== target) return;
      clearTimeout(target.timeout);
      current = undefined;
      if (!restored) {
        reply(command.requestId, undefined, "Guest worker ended during restore");
        return;
      }
      send({ type: "exited", machineId: target.machineId, leaseId: target.leaseId });
    });
    const key = command.envelope ? await unwrapKey(command.envelope, keys.privateKey, command.machineId) : undefined;
    if (closed || current !== target) throw new Error("Restore was cancelled");
    worker.postMessage({ kind: "key", key });
  }

  async function dispatch(command: Command) {
    if (command.kind === "run") return runGuest(command);
    if (command.kind === "stop") {
      if (current?.machineId === command.machineId && current.leaseId === command.leaseId) await finish(current);
      reply(command.requestId, { stopped: true });
      return;
    }
    if (!current || current.machineId !== command.machineId) throw new Error("Machine is not running on this host");
    current.worker.postMessage(command);
  }

  const heartbeat = setInterval(() => send({ type: "heartbeat", machines: current ? [current.machineId] : [] }), 5000);
  heartbeat.unref();
  const done = new Promise<void>((resolve) => socket.once("close", () => {
    closed = true;
    clearInterval(heartbeat);
    void (current ? finish(current) : Promise.resolve()).finally(resolve);
  }));
  socket.on("error", () => socket.terminate());
  socket.on("message", (raw) => {
    let command: Command;
    try { command = JSON.parse(raw.toString()) as Command; }
    catch { socket.close(1007); return; }
    void dispatch(command).catch((error: unknown) => {
      reply(command.requestId, undefined, error instanceof Error ? error.message : "Agent operation failed");
    }).catch(() => socket.close(1007));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  send({ type: "hello", region: options.region, publicKey: keys.publicKey });
  return {
    done,
    async close() { socket.terminate(); await done; },
  };
}
