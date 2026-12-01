import { createServer } from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Database, makeServer } from "@jauntsh/server";
import type { ChunkStore, SqliteDatabase } from "@jauntsh/server";
import type { StoredManifest } from "@jauntsh/shared";

type TestEnvironment<Db = Database> = {
  app: Awaited<ReturnType<typeof makeServer>>;
  apiUrl: string;
  token: string;
  hostToken: string;
  otherToken: string;
  chunks: Map<string, Buffer>;
  manifests: Map<string, StoredManifest>;
  stats: { puts: number; gets: number; failAfter: number };
  db: Db;
  storage: ChunkStore;
  close(): Promise<void>;
};

type FixtureOptions = { rateMbps?: number; web?: boolean; storage?: ChunkStore; objectOrigins?: string[] };

export function fixture(options: FixtureOptions & { db: SqliteDatabase }): Promise<TestEnvironment<SqliteDatabase>>;
export function fixture(options?: FixtureOptions): Promise<TestEnvironment>;
export async function fixture(
  options: FixtureOptions & { db?: SqliteDatabase } = {},
): Promise<TestEnvironment<Database | SqliteDatabase>> {
  const nativeUrl = process.env.JAUNT_TEST_DATABASE;
  const pg = options.db || nativeUrl ? undefined : await PGlite.create();
  const pgServer = pg ? new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: 0 }) : undefined;
  await pgServer?.start();
  const db = options.db ?? new Database(nativeUrl ?? ("postgres://postgres@" + pgServer!.getServerConn() + "/postgres"), nativeUrl ? 10 : 1);
  const chunks = new Map<string, Buffer>();
  const manifests = new Map<string, StoredManifest>();
  const secret = randomBytes(32);
  const stats = { puts: 0, gets: 0, failAfter: Infinity };
  const due = { upload: 0, download: 0 };
  async function pace(direction: keyof typeof due, length: number) {
    if (!options.rateMbps) return;
    const now = performance.now();
    due[direction] = Math.max(due[direction], now) + length * 8 / (options.rateMbps * 1000);
    await delay(due[direction] - now);
  }
  const sign = (method: string, key: string) => createHmac("sha256", secret).update(method + ":" + key).digest("base64url");
  const objects = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url!, "http://127.0.0.1");
      const key = url.pathname.slice(1);
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-methods", "GET, PUT, OPTIONS");
      res.setHeader("access-control-allow-headers", "if-none-match, content-type");
      if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
      if (url.searchParams.get("signature") !== sign(req.method!, key)) { res.writeHead(403).end(); return; }
      if (req.method === "PUT") {
        const parts = [];
        for await (const part of req) {
          if (stats.puts >= stats.failAfter) { req.destroy(); return; }
          parts.push(part as Buffer);
        }
        if (chunks.has(key)) { res.writeHead(412).end(); return; }
        const body = Buffer.concat(parts);
        chunks.set(key, body);
        stats.puts++;
        await pace("upload", body.length);
        res.writeHead(200).end();
      } else {
        const bytes = chunks.get(key);
        if (!bytes) res.writeHead(404).end();
        else {
          stats.gets++;
          await pace("download", bytes.length);
          res.writeHead(200, { "content-length": bytes.length }).end(bytes);
        }
      }
    })().catch(() => res.writeHead(500).end());
  });
  await new Promise<void>((resolve) => objects.listen(0, "127.0.0.1", resolve));
  const objectUrl = "http://127.0.0.1:" + (objects.address() as { port: number }).port;
  const key = (machine: string, hash: string) => machine + "/" + hash;
  const signedUrl = (method: string, flatKey: string) => objectUrl + "/" + flatKey + "?signature=" + sign(method, flatKey);
  const storage: ChunkStore = options.storage ?? {
    async exists(machine, hash) { return chunks.has(key(machine, hash)); },
    async signGet(machine, hash) { return signedUrl("GET", key(machine, hash)); },
    async signPut(machine, hash) { return signedUrl("PUT", key(machine, hash)); },
    async putManifest(machine, manifest) { manifests.set(key(machine, String(manifest.seq)), manifest); },
    async deleteManifest(machine, seq) { manifests.delete(key(machine, String(seq))); },
    async deleteChunk(machine, hash) { chunks.delete(key(machine, hash)); },
  };
  const token = randomBytes(32).toString("base64url");
  const hostToken = randomBytes(32).toString("base64url");
  const otherToken = randomBytes(32).toString("base64url");
  const app = await makeServer({
    db, storage, owners: { test: token, other: otherToken },
    hosts: [{ id: "host-1", token: hostToken, owner: "test" }],
    web: options.web ? {
      directory: fileURLToPath(new URL("../web/dist/", import.meta.url)),
      objectOrigins: options.objectOrigins ?? [objectUrl],
    } : undefined,
    corsOrigins: ["http://127.0.0.1:4173"], allowPlaintext: true,
    logger: process.env.JAUNT_TEST_LOG === "1",
  });
  const apiUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  return {
    app, apiUrl, token, hostToken, otherToken, chunks, manifests, stats, db, storage,
    async close() {
      await app.close();
      await new Promise<void>((resolve) => objects.close(() => resolve()));
      await db.close();
      await pgServer?.stop();
      await pg?.close();
    },
  };
}
