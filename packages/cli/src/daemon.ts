import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { client, remember, runtimeDir } from "./config.js";
import type { Settings } from "./config.js";
import { boot } from "./boot.js";
import type { Machine } from "@jauntsh/sdk";

export type Job = { config: Settings } & (
  | { kind: "run"; name: string; distro: string; mem: number; network?: boolean }
  | { kind: "resume" | "pull"; link: string; key?: string }
);

process.once("message", (job: Job) => {
  void run(job).catch((error: Error) => {
    if (process.connected) process.send?.({ error: error.message }, () => process.exit(1));
    else process.exit(1);
  });
});

async function run(job: Job) {
  const jaunt = await client(job.config);
  const machine = job.kind === "run" ? await boot(jaunt, job) : jaunt.connect(job.link, job.key);
  if (job.kind === "pull") await machine.bringBack();
  const local = job.kind === "resume" ? await jaunt.resumeMachine(job.link, { key: job.key }) : machine;
  const vm = local.kernel!;
  try {
    const existing = local.ttys[0];
    const shell = existing ? await vm.attach(existing) : await vm.spawn("sh", [], { detachable: true });
    if (!shell) throw new Error("Could not attach a terminal");
    const socketPath = join(runtimeDir, randomBytes(7).toString("hex") + ".sock");
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    let output: Buffer = Buffer.alloc(0);
    const server = createServer((request, response) => {
      void handleAction(local, request, response).catch((error: Error) => sendJson(response, 400, { error: error.message }));
    });
    const sockets = new WebSocketServer({ server, path: "/terminal", maxPayload: 16_384 });
    sockets.on("connection", (peer) => {
      peer.on("error", () => peer.terminate());
      if (output.length) peer.send(output);
      peer.on("message", (bytes) => void shell.write(new Uint8Array(bytes as Buffer)).catch(() => peer.close(1011)));
    });
    void (async () => {
      for await (const bytes of shell.output) {
        output = Buffer.concat([output, bytes]).subarray(-48 * 1024);
        for (const peer of sockets.clients) {
          if (peer.readyState !== WebSocket.OPEN) continue;
          if (peer.bufferedAmount > 512 * 1024) peer.close(1013, "Terminal receiver too slow");
          else peer.send(bytes);
        }
      }
    })().catch(() => undefined).finally(() => {
      for (const peer of sockets.clients) peer.close();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const name = job.kind === "run" ? job.name : (await local.status()).name;
    const entry = { id: local.id, name, link: local.link, socket: socketPath };
    await remember(entry);
    process.send?.({ entry });
    await vm.exited;
    for (const peer of sockets.clients) peer.terminate();
    server.close();
    await rm(socketPath, { force: true });
  } finally { await local.stop().catch(() => undefined); }
}

async function handleAction(machine: Machine, request: IncomingMessage, response: ServerResponse) {
  if (request.method !== "POST") return response.writeHead(404).end();
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
  switch (pathname) {
    case "/save": {
      const result = await machine.save({ stop: searchParams.get("stop") === "1", label: searchParams.get("label") ?? undefined });
      return sendJson(response, 200, result);
    }
    case "/push":
      return sendJson(response, 200, await machine.moveToCloud({ region: searchParams.get("region") ?? undefined }));
    case "/stop":
      await machine.stop();
      return sendJson(response, 200, { stopped: true });
    default:
      return response.writeHead(404).end();
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  return response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
