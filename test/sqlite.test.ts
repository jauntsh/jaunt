import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SqliteDatabase } from "@jauntsh/server";
import { UNKERNEL_VERSION } from "@jauntsh/shared";
import type { SealedManifest } from "@jauntsh/shared";
import { fixture } from "./fixture.js";
import { verifyBackendContract } from "./backend-contract.js";

it("preserves storage, lease, and publication invariants with SQLite", async () => {
  const env = await fixture({ db: new SqliteDatabase(":memory:") });
  try { await verifyBackendContract(env.db, env.storage); }
  finally { await env.close(); }
}, 20_000);

it("serializes competing SQLite connections and reopens checkpoint history and share grants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "jaunt-sqlite-"));
  const path = join(directory, "jaunt.sqlite");
  const env = await fixture({ db: new SqliteDatabase(path) });
  const other = new SqliteDatabase(path);
  let reopened: SqliteDatabase | undefined;
  try {
    await other.migrate();
    const { id } = await env.db.create("owner", "persistent guest", true);
    const contenders = [env.db, other];
    const results = await Promise.allSettled(contenders.map((db) => db.lease("owner", id, { seq: null, browser: true })));
    const winners = results.flatMap((result, index) => result.status === "fulfilled" ? [{ db: contenders[index], lease: result.value }] : []);
    expect(winners).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ statusCode: 409 }) }));

    const [winner] = winners;
    const hash = "p_" + "a".repeat(64);
    const unused = "p_" + "b".repeat(64);
    const manifest: SealedManifest = {
      format: "jaunt/2", machineId: id, seq: 1, parent: null,
      unkernel: { version: UNKERNEL_VERSION, fingerprint: "test" }, iv: "a".repeat(16), ciphertext: "opaque",
    };
    await winner.db.rememberUploads("owner", id, winner.lease.leaseId, [hash, unused]);
    env.chunks.set(id + "/" + hash, Buffer.from("referenced"));
    env.chunks.set(id + "/" + unused, Buffer.from("abandoned"));
    await winner.db.publish("owner", id, winner.lease.leaseId, manifest, [hash], env.storage, { label: "saved" });
    const share = await winner.db.createShare("owner", id, 1, "digest", new Date(Date.now() + 60_000).toISOString());
    await winner.db.release("owner", id, winner.lease.leaseId);
    await other.close();
    await env.close();

    reopened = new SqliteDatabase(path);
    await reopened.migrate();
    expect(await reopened.manifest("owner", id, "latest")).toEqual(manifest);
    expect(await reopened.checkpoints("owner", id, "saved")).toEqual([expect.objectContaining({ seq: 1, label: "saved" })]);
    expect(await reopened.sharedCheckpoint(share.id, "digest")).toEqual(manifest);
    await expect(reopened.requireCheckpointObjects(id, 1, [unused])).rejects.toMatchObject({ statusCode: 404 });

    const raw = new DatabaseSync(path);
    try {
      raw.prepare("UPDATE jaunt_chunks SET touched_at=? WHERE machine_id=?").run("2000-01-01T00:00:00.000Z", id);
    } finally { raw.close(); }
    await reopened.collect(env.storage, 30);
    expect(env.chunks.has(id + "/" + hash)).toBe(true);
    expect(env.chunks.has(id + "/" + unused)).toBe(false);
    await reopened.revokeShare("owner", id, share.id);
    await expect(reopened.sharedCheckpoint(share.id, "digest")).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    await other.close();
    if (reopened) await reopened.close();
    else await env.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
