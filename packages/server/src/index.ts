import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { URL_BATCH, objectIds, objectIdSchema, packIdSchema, idSchema, labelSchema, shareIdSchema, storedManifestSchema } from "@jauntsh/shared";
import type { HostMessage, Lease } from "@jauntsh/shared";
import { bearer, createAuth, hashToken } from "./auth.js";
import { HttpError } from "./db.js";
import type { Coordinator } from "./db.js";
import { Host, Hosts } from "./hosts.js";
import type { HostCredential, HostProvider } from "./hosts.js";
import type { ChunkStore } from "./storage.js";
import { resumePage } from "./web.js";
import type { ResumePageOptions } from "./web.js";

export { Database } from "./db.js";
export { SqliteDatabase } from "./sqlite.js";
export type { Coordinator } from "./db.js";
export type { HostProvider } from "./hosts.js";
export { s3Store, chunkKey } from "./storage.js";
export type { ChunkStore } from "./storage.js";

type Returning = { owner: string; host: Host; id: string; source: string; target: Lease; timer: NodeJS.Timeout };

const uuid = z.uuid();
const sequence = z.number().int().positive();
const machineParams = z.object({ id: idSchema });
const parseId = (params: unknown) => machineParams.parse(params).id;
const objectHashes = z.array(objectIdSchema).max(URL_BATCH);
const chunkRequest = z.object({
  machineId: idSchema, hashes: objectHashes, leaseId: uuid.optional(), seq: sequence.optional(),
});

export async function makeServer(options: {
  db: Coordinator; storage: ChunkStore; owners: Record<string, string>; hosts?: HostCredential[];
  corsOrigins?: string[]; allowPlaintext?: boolean; logger?: boolean;
  web?: ResumePageOptions;
  revokedRuntimes?: string[];
  hostProvider?: HostProvider;
  enrollHost?: HostProvider["enroll"];
  provisionHost?: HostProvider["provision"];
  terminateHost?: HostProvider["terminate"];
}) {
  const { db, storage } = options;
  const provider = options.hostProvider ?? { enroll: options.enrollHost, provision: options.provisionHost, terminate: options.terminateHost };
  await db.migrate();
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 16 * 2 ** 20, requestTimeout: 200_000 });
  if (options.corsOrigins?.length) await app.register(cors, {
    origin: options.corsOrigins, methods: ["GET", "POST", "DELETE", "OPTIONS"],
  });
  const hosts = new Hosts();
  const { principal, ownerOnly, tokenFor } = createAuth(options.owners);
  const hostCreds = new Map((options.hosts ?? []).map(({ id, token, owner }) => [
    id, { owner, digest: hashToken(token), expiresAt: Infinity },
  ]));
  const returning = new Map<string, Returning>();
  const provisioning = new Map<string, Promise<Host>>();
  const managedHosts = new Set<string>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const reapIdleHosts = setInterval(() => {
    const terminate = provider.terminate?.bind(provider);
    if (!terminate) return;
    for (const host of hosts.items.values()) {
      if (!managedHosts.has(host.id) || host.occupied || Date.now() - host.idleSince < 300_000) continue;
      host.occupied = true;
      void terminate(host.id).then(() => {
        managedHosts.delete(host.id);
        host.socket.terminate();
      }, (error) => {
        host.occupied = false;
        app.log.error(error);
      });
    }
  }, 30_000);
  reapIdleHosts.unref();

  const clearReturn = (transferId: string) => {
    const transfer = returning.get(transferId);
    if (transfer) clearTimeout(transfer.timer);
    returning.delete(transferId);
    return transfer;
  };
  async function availableHost(owner: string, region?: string) {
    try { return hosts.choose(owner, region); }
    catch (error) { if (!provider.provision) throw error; }
    const request = owner + "/" + (region ?? "default");
    const pending = provisioning.get(request);
    if (pending) return pending;
    const spawn = (async () => {
      const id = await provider.provision!(owner, region);
      managedHosts.add(id);
      for (let attempt = 0; attempt < 110; attempt++) {
        await delay(1000);
        const host = hosts.items.get(id);
        if (host?.alive && host.publicKey) return host;
      }
      await provider.terminate?.(id);
      managedHosts.delete(id);
      throw new HttpError(503, "EC2 host did not register in time");
    })().finally(() => provisioning.delete(request));
    provisioning.set(request, spawn);
    return spawn;
  }
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: error.issues[0]?.message ?? "Invalid request" });
    if (error instanceof HttpError) return reply.code(error.statusCode).send({ error: error.message });
    if (error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    app.log.error(error);
    return reply.code(500).send({ error: "Internal server error" });
  });

  app.get("/health", () => ({ ok: true }));
  app.get("/v1/runtimes", (_req, res) => res.header("cache-control", "max-age=300").send({ revoked: options.revokedRuntimes ?? [] }));
  if (options.web) await resumePage(app, options.web);
  else app.get("/m/:id", async (req) => {
    const id = parseId(req.params);
    return { machineId: id, resume: "Run jaunt resume with the full link and your API token." };
  });
  app.post("/v1/hosts/enroll", async (req) => {
    if (!provider.enroll) throw new HttpError(404, "Host enrollment is disabled");
    const body = z.object({ document: z.string().max(20_000), signature: z.string().max(20_000) }).parse(req.body);
    const credential = await provider.enroll(body);
    hostCreds.set(credential.id, { owner: credential.owner, digest: hashToken(credential.token), expiresAt: Date.now() + 600_000 });
    return credential;
  });
  app.post("/v1/machines", async (req, res) => {
    const owner = ownerOnly(req.headers.authorization);
    const { name, encrypted } = z.object({ name: z.string().min(1).max(128), encrypted: z.boolean() }).parse(req.body);
    if (!encrypted && !options.allowPlaintext) throw new HttpError(403, "Plaintext checkpoints are disabled");
    return res.code(201).send(await db.create(owner, name, encrypted));
  });
  app.get("/v1/machines", (req) => db.list(ownerOnly(req.headers.authorization)));
  app.get("/v1/machines/:id", (req) => {
    const id = parseId(req.params);
    return db.status(principal(req.headers.authorization, id).owner, id);
  });
  app.post("/v1/machines/:id/browser-session", async (req, res) => {
    const id = parseId(req.params);
    const owner = ownerOnly(req.headers.authorization);
    const { save } = z.object({ save: z.boolean().optional() }).optional().parse(req.body) ?? {};
    await db.row(owner, id);
    const exp = Date.now() + 60 * 60_000;
    const token = tokenFor({ owner, machine: id, exp, ...(save ? { save: true } : {}) }, "browser");
    return res.header("cache-control", "no-store").send({ token, expiresAt: new Date(exp).toISOString(), save: save === true });
  });
  app.delete("/v1/machines/:id", async (req, res) => {
    await db.remove(ownerOnly(req.headers.authorization), parseId(req.params));
    return res.code(204).send();
  });
  app.post("/v1/machines/:id/lease", (req) => {
    const id = parseId(req.params);
    const auth = principal(req.headers.authorization, id);
    const body = z.union([
      z.object({ leaseId: uuid, recover: z.boolean().optional() }),
      z.object({ seq: z.number().int().positive().nullable(), browser: z.boolean().optional() }),
    ]).parse(req.body);
    return db.lease(auth.owner, id, auth.browser && "seq" in body ? { ...body, browser: true } : body, auth.host);
  });
  app.post("/v1/machines/:id/lease/recover-browser", async (req, res) => {
    const id = parseId(req.params);
    const owner = ownerOnly(req.headers.authorization);
    z.object({ previousTabClosed: z.literal(true) }).parse(req.body);
    await db.recoverBrowser(owner, id);
    return res.code(204).send();
  });
  app.delete("/v1/machines/:id/lease/:leaseId", async (req, res) => {
    const { id, leaseId } = z.object({ id: idSchema, leaseId: uuid }).parse(req.params);
    const auth = principal(req.headers.authorization, id);
    await db.release(auth.owner, id, leaseId);
    return res.code(204).send();
  });
  app.get("/v1/machines/:id/manifests/:seq", (req) => {
    const { id, seq } = z.object({ id: idSchema, seq: z.union([z.literal("latest"), z.coerce.number().int().positive()]) }).parse(req.params);
    return db.manifest(principal(req.headers.authorization, id).owner, id, seq);
  });
  app.get("/v1/machines/:id/checkpoints", (req) => {
    const id = parseId(req.params);
    const { label } = z.object({ label: labelSchema.optional() }).parse(req.query);
    return db.checkpoints(ownerOnly(req.headers.authorization), id, label);
  });
  app.post("/v1/machines/:id/manifests", async (req, res) => {
    const id = parseId(req.params);
    const auth = principal(req.headers.authorization, id);
    const { manifest, leaseId, objects, label, rollback } = z.object({
      manifest: storedManifestSchema, leaseId: uuid, objects: z.array(objectIdSchema).max(65_536).optional(),
      label: labelSchema.optional(), rollback: z.object({ fromSeq: sequence, nextLeaseId: uuid }).optional(),
    }).parse(req.body);
    if (manifest.machineId !== id) throw new HttpError(400, "Manifest belongs to another machine");
    const references = manifest.format === "jaunt/2" ? z.array(packIdSchema).min(1).parse(objects) : objectIds(manifest);
    if (auth.browser && !auth.save) throw new HttpError(403, "This browser link can resume the machine but not save it");
    if (rollback && auth.machine) throw new HttpError(403, "Historical rollback requires an owner token");
    if (rollback && (rollback.nextLeaseId === leaseId || rollback.fromSeq >= manifest.seq)) throw new HttpError(400, "Invalid rollback publication");
    const lease = await db.publish(auth.owner, id, leaseId, manifest, [...new Set(references)], storage, { label, rollback });
    return res.code(201).send({ seq: manifest.seq, lease });
  });
  app.post("/v1/machines/:id/shares", async (req, res) => {
    const id = parseId(req.params);
    const owner = ownerOnly(req.headers.authorization);
    const { seq, expiresInMs } = z.object({
      seq: z.union([sequence, z.literal("latest")]), expiresInMs: z.number().int().min(60_000).max(30 * 86_400_000),
    }).parse(req.body);
    const grant = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + expiresInMs).toISOString();
    const share = await db.createShare(owner, id, seq, hashToken(grant).toString("hex"), expiresAt);
    return res.header("cache-control", "no-store").code(201).send({ ...share, grant, expiresAt });
  });
  app.delete("/v1/machines/:id/shares/:shareId", async (req, res) => {
    const { id, shareId } = z.object({ id: idSchema, shareId: shareIdSchema }).parse(req.params);
    await db.revokeShare(ownerOnly(req.headers.authorization), id, shareId);
    return res.code(204).send();
  });
  async function sharedCheckpoint(params: unknown, authorization?: string) {
    const id = z.object({ id: shareIdSchema }).parse(params).id;
    const grant = bearer(authorization);
    if (!/^[\w-]{43}$/.test(grant)) throw new HttpError(404, "Share is unavailable");
    return db.sharedCheckpoint(id, hashToken(grant).toString("hex"));
  }
  async function signDownloads(machineId: string, hashes: string[]) {
    const entries = await Promise.all(hashes.map(async (hash) => [hash, await storage.signGet(machineId, hash)] as const));
    return Object.fromEntries(entries);
  }
  app.get("/v1/shares/:id", async (req, res) => {
    res.header("cache-control", "no-store");
    return sharedCheckpoint(req.params, req.headers.authorization);
  });
  app.post("/v1/shares/:id/urls", async (req, res) => {
    res.header("cache-control", "no-store");
    const manifest = await sharedCheckpoint(req.params, req.headers.authorization);
    const body = z.object({ hashes: objectHashes }).parse(req.body);
    const hashes = [...new Set(body.hashes)];
    await db.requireCheckpointObjects(manifest.machineId, manifest.seq, hashes);
    return signDownloads(manifest.machineId, hashes);
  });
  app.post("/v1/chunks/urls", async (req) => {
    const { machineId, hashes: requested, seq } = chunkRequest.parse(req.body);
    const auth = principal(req.headers.authorization, machineId);
    await db.row(auth.owner, machineId);
    const hashes = [...new Set(requested)];
    if (auth.browser) {
      if (seq === undefined) throw new HttpError(400, "Checkpoint sequence is required");
      await db.requireCheckpointObjects(machineId, seq, hashes);
    }
    return signDownloads(machineId, hashes);
  });
  app.post("/v1/chunks/missing", async (req) => {
    const { machineId, hashes: requested, leaseId } = chunkRequest.parse(req.body);
    const auth = principal(req.headers.authorization, machineId);
    await db.row(auth.owner, machineId);
    if (auth.browser && !auth.save) throw new HttpError(403, "This browser link can resume the machine but not save it");
    if (auth.browser && !leaseId) throw new HttpError(400, "A lease is required for browser uploads");
    const hashes = [...new Set(requested)];
    await db.rememberUploads(auth.owner, machineId, leaseId, hashes);
    const urls: Record<string, string> = {};
    await Promise.all(hashes.map(async (hash) => {
      if (await storage.exists(machineId, hash)) return;
      urls[hash] = await storage.signPut(machineId, hash);
    }));
    return urls;
  });

  const runBody = z.discriminatedUnion("phase", [
    z.object({ phase: z.literal("prepare"), region: z.string().max(64).optional() }),
    z.object({
      phase: z.literal("start"), seq: z.number().int().positive(), leaseId: uuid, hostId: z.string().max(100),
      envelope: z.object({ publicKey: z.string().max(128), iv: z.string().max(32), data: z.string().max(100) }).optional(),
    }),
  ]);
  app.post("/v1/machines/:id/run", async (req) => {
    const id = parseId(req.params);
    const owner = ownerOnly(req.headers.authorization);
    const row = await db.row(owner, id);
    const body = runBody.parse(req.body);
    if (body.phase === "prepare") {
      const host = await availableHost(owner, body.region);
      return { hostId: host.id, publicKey: host.publicKey };
    }
    if (row.host_id) throw new HttpError(409, "Machine already runs on a cloud host");
    if (row.encrypted !== Boolean(body.envelope)) throw new HttpError(400, "A machine key envelope is required for encrypted checkpoints");
    const host = hosts.get(owner, body.hostId);
    if (host.occupied) throw new HttpError(409, "Selected host is busy");
    host.occupied = true;
    let target: Lease | undefined;
    try {
      target = await db.handoff(owner, id, body.leaseId, body.seq, host.id);
      const token = tokenFor({ owner, machine: id, host: host.id, exp: Date.now() + 24 * 3_600_000 });
      await host.call({ kind: "run", machineId: id, seq: body.seq, lease: target, token, envelope: body.envelope });
      return { hostId: host.id, attachUrl: "/v1/machines/" + id + "/attach" };
    } catch (error) {
      if (!target) host.occupied = false;
      else {
        try {
          await host.call({ kind: "stop", machineId: id, leaseId: target.leaseId }, 9000);
          await db.rollback(owner, id, target.leaseId, body.leaseId, null, row.browser_guard);
          host.occupied = false;
        } catch {
          // Leave the destination's lease in place when its stop cannot be confirmed.
        }
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "Cloud restore failed");
    }
  });

  const returnBody = z.discriminatedUnion("phase", [
    z.object({ phase: z.literal("prepare"), browser: z.boolean().optional() }),
    z.object({ phase: z.literal("commit"), transferId: uuid, leaseId: uuid }),
    z.object({ phase: z.literal("abort"), transferId: uuid, leaseId: uuid }),
  ]);
  app.post("/v1/machines/:id/return", async (req, res) => {
    const owner = ownerOnly(req.headers.authorization);
    const id = parseId(req.params);
    const body = returnBody.parse(req.body);
    if (body.phase !== "prepare") {
      const transfer = returning.get(body.transferId);
      if (!transfer || transfer.owner !== owner || transfer.id !== id || transfer.target.leaseId !== body.leaseId) {
        throw new HttpError(409, "Handoff is unavailable");
      }
      clearReturn(body.transferId);
      const decision = body.phase === "commit" ? "stop" : "continue";
      if (decision === "continue") await db.rollback(owner, id, transfer.target.leaseId, transfer.source, transfer.host.id);
      await transfer.host.call({ kind: "settle", machineId: id, transferId: body.transferId, decision }, 9000);
      return res.code(204).send();
    }
    const row = await db.row(owner, id);
    if (!row.host_id || !row.lease_id) throw new HttpError(409, "Machine does not run in the cloud");
    const host = hosts.get(owner, row.host_id);
    const transferId = randomUUID();
    let lease: Lease | undefined;
    try {
      const { seq } = await host.call<{ seq: number }>({ kind: "save", machineId: id, transferId }, 180_000);
      lease = await db.handoff(owner, id, row.lease_id, seq, null, body.browser);
      const timer = setTimeout(() => {
        if (clearReturn(transferId)) host.send({ kind: "settle", machineId: id, transferId, decision: "stop" });
      }, 150_000);
      timer.unref();
      returning.set(transferId, { host, owner, id, source: row.lease_id, target: lease, timer });
      return { transferId, seq, lease };
    } catch (error) {
      if (!lease) host.send({ kind: "settle", machineId: id, transferId, decision: "continue" });
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "Cloud checkpoint failed");
    }
  });

  function handleHostMessage(host: Host, message: HostMessage) {
    host.lastSeen = Date.now();
    switch (message.type) {
      case "hello":
        if (typeof message.publicKey !== "string" || typeof message.region !== "string") return;
        host.publicKey = message.publicKey;
        host.region = message.region;
        return;
      case "reply":
        host.reply(message);
        return;
      case "terminal": {
        const client = host.streams.get(message.streamId);
        if (client?.readyState !== WebSocket.OPEN) return;
        if (client.bufferedAmount > 512 * 1024) {
          client.close(1013, "Terminal receiver too slow");
          return;
        }
        client.send(Buffer.from(message.data, "base64url"));
        return;
      }
      case "terminalClosed":
        host.streams.get(message.streamId)?.close();
        return;
      case "exited":
        host.occupied = false;
        void db.release(host.owner, message.machineId, message.leaseId).catch((error) => app.log.error(error));
    }
  }

  app.server.on("upgrade", (req, socket, head) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/v1/hosts/connect") {
        const id = String(req.headers["x-jaunt-host"] ?? "");
        const record = hostCreds.get(id);
        if (!record || record.expiresAt <= Date.now() || !timingSafeEqual(hashToken(bearer(req.headers.authorization)), record.digest)) {
          throw new HttpError(401, "Invalid host credentials");
        }
        const existing = hosts.items.get(id);
        if (existing?.alive) throw new HttpError(409, "Host already connected");
        sockets.handleUpgrade(req, socket, head, (ws) => {
          const host = new Host(id, record.owner, ws);
          hosts.items.set(id, host);
          ws.on("error", () => ws.terminate());
          ws.on("close", () => {
            host.close();
            if (hosts.items.get(id) === host) hosts.items.delete(id);
            if (managedHosts.has(id)) void provider.terminate?.(id).then(() => managedHosts.delete(id), (error) => app.log.error(error));
          });
          ws.on("message", (raw) => {
            let message: HostMessage;
            try {
              message = JSON.parse(raw.toString()) as HostMessage;
            } catch {
              ws.close(1007);
              return;
            }
            handleHostMessage(host, message);
          });
        });
        return;
      }
      const id = idSchema.parse(path.match(/^\/v1\/machines\/([^/]+)\/attach$/)?.[1]);
      const owner = ownerOnly(req.headers.authorization);
      const row = await db.row(owner, id);
      const host = hosts.get(owner, row.host_id);
      sockets.handleUpgrade(req, socket, head, (ws) => {
        const streamId = randomUUID();
        host.streams.set(streamId, ws);
        ws.on("error", () => ws.terminate());
        ws.on("close", () => {
          host.streams.delete(streamId);
          host.send({ kind: "detach", machineId: id, streamId });
        });
        void host.call({ kind: "attach", machineId: id, streamId }, 9000).catch(() => ws.close(1011, "Terminal unavailable"));
        ws.on("message", (raw) => {
          const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          if (bytes.length > 16_384) return ws.close(1009, "Terminal message too large");
          host.send({ kind: "terminal", machineId: id, streamId, data: bytes.toString("base64url") });
        });
      });
    })().catch((error) => {
      const status = error instanceof HttpError ? error.statusCode : 400;
      socket.end("HTTP/1.1 " + status + " Upgrade rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    });
  });
  app.addHook("preClose", async () => {
    clearInterval(reapIdleHosts);
    for (const client of sockets.clients) client.terminate();
    for (const id of returning.keys()) clearReturn(id);
    sockets.close();
  });
  return app;
}
