import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { CHUNK_SIZE, UNKERNEL_VERSION } from "@jauntsh/shared";
import type { ChunkStore, Coordinator } from "@jauntsh/server";
import type { Lease, Manifest } from "@jauntsh/shared";

export async function verifyBackendContract(db: Coordinator, store: ChunkStore) {
  const owner = "contract-" + randomUUID();
  const { id } = await db.create(owner, "adapter contract", false);
  const bytes = randomBytes(64);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const layout: Manifest["memory"] = { bytes: CHUNK_SIZE, chunkSize: CHUNK_SIZE, chunks: [[0, hash]] };
  const first: Manifest = {
    format: "jaunt/1", machineId: id, seq: 1, parent: null, createdAt: new Date().toISOString(),
    unkernel: { version: UNKERNEL_VERSION, fingerprint: "contract", cpus: 1, memory64: false },
    kernel: layout, memory: layout, disks: [], encryption: { alg: "none" },
  };
  const second = { ...first, seq: 2, parent: 1 };
  const leases: Lease[] = [];
  let uploaded = false;
  let published = false;
  try {
    const racers = await Promise.allSettled([db.lease(owner, id, { seq: null }), db.lease(owner, id, { seq: null })]);
    const wins = racers.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    leases.push(...wins);
    assert.equal(wins.length, 1, "A single writer must win the lease race");
    assert.ok(racers.some((result) => result.status === "rejected" && result.reason.statusCode === 409));
    const [lease] = wins;
    await assert.rejects(db.publish(owner, id, lease.leaseId, first, [hash], store), { statusCode: 409 });
    assert.equal((await db.status(owner, id)).seq, null);
    await db.rememberUploads(owner, id, lease.leaseId, [hash]);
    uploaded = true;
    const put = await fetch(await store.signPut(id, hash), { method: "PUT", headers: { "if-none-match": "*" }, body: bytes });
    assert.ok(put.ok, "A signed upload must be accepted");
    await put.body?.cancel();
    assert.equal(await store.exists(id, hash), true);
    const get = await fetch(await store.signGet(id, hash));
    assert.ok(get.ok);
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
    published = true;
    await db.publish(owner, id, lease.leaseId, first, [hash], store);
    await assert.rejects(db.publish(owner, id, lease.leaseId, first, [hash], store), { statusCode: 409 });
    const target = await db.handoff(owner, id, lease.leaseId, 1, null);
    leases.push(target);
    await assert.rejects(db.publish(owner, id, lease.leaseId, second, [hash], store), { statusCode: 409 });
    await db.rollback(owner, id, target.leaseId, lease.leaseId, null);
    await assert.rejects(db.lease(owner, id, { leaseId: target.leaseId }), { statusCode: 409 });
    const nextLeaseId = randomUUID();
    const rolled = await db.publish(owner, id, lease.leaseId, second, [hash], store, { rollback: { fromSeq: 1, nextLeaseId } });
    assert.equal(rolled?.leaseId, nextLeaseId);
    if (rolled) leases.push(rolled);
    assert.equal((await db.manifest(owner, id, "latest")).seq, 2);
    await db.release(owner, id, lease.leaseId);
    assert.equal((await db.status(owner, id)).leaseHolder, "local");
  } finally {
    await Promise.all(leases.map(({ leaseId }) => db.release(owner, id, leaseId)));
    await db.remove(owner, id);
    if (uploaded) await store.deleteChunk(id, hash);
    if (published) await Promise.all([store.deleteManifest(id, 1), store.deleteManifest(id, 2)]);
  }
}
