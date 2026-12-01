import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { LEASE_MS } from "@jaunt/shared";
import type { CheckpointInfo, Lease, MachineStatus, StoredManifest } from "@jaunt/shared";
import type { ChunkStore } from "./storage.js";

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

type MachineRow = {
  id: string; owner: string; name: string; encrypted: boolean; seq: number | null;
  lease_id: string | null; expires_at: Date | null; host_id: string | null;
  browser_guard: boolean;
  last_save: Date | null; size: number | null; deleted_at: Date | null;
};
type Tx = postgres.TransactionSql;
type Publication = { label?: string; rollback?: { fromSeq: number; nextLeaseId: string } };

export type Coordinator = Pick<Database,
  "migrate" | "create" | "row" | "status" | "list" | "remove" | "lease" | "release" | "recoverBrowser" |
  "handoff" | "rollback" | "rememberUploads" | "publish" | "manifest" | "checkpoints" | "requireCheckpointObjects" |
  "createShare" | "sharedCheckpoint" | "revokeShare"
>;

const running = (row: MachineRow) => Boolean(row.lease_id && (row.browser_guard || (row.expires_at && row.expires_at.getTime() > Date.now())));
const status = (row: MachineRow): MachineStatus => {
  const active = running(row);
  return {
    id: row.id, name: row.name, seq: row.seq,
    location: active ? row.host_id ? "cloud" : "local" : "saved",
    host: active ? row.host_id ?? undefined : undefined,
    leaseHolder: active ? row.host_id ?? (row.browser_guard ? "browser" : "local") : undefined,
    browserLeaseExpired: row.browser_guard && running(row) && (row.expires_at?.getTime() ?? 0) <= Date.now() ? true : undefined,
    lastSave: row.last_save?.toISOString(), size: row.size === null ? undefined : Number(row.size),
  };
};
const makeLease = (): Lease => ({ leaseId: randomUUID(), expiresAt: new Date(Date.now() + LEASE_MS).toISOString() });

export class Database {
  readonly sql;
  constructor(url: string, maxConnections = 10) { this.sql = postgres(url, { max: maxConnections }); }

  async migrate() {
    await this.sql`
      CREATE TABLE IF NOT EXISTS jaunt_machines (
        id text PRIMARY KEY, owner text NOT NULL, name text NOT NULL, encrypted boolean NOT NULL,
        seq integer, lease_id uuid, expires_at timestamptz, host_id text, last_save timestamptz,
        size bigint, created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
      )
    `;
    await this.sql`ALTER TABLE jaunt_machines ADD COLUMN IF NOT EXISTS browser_guard boolean NOT NULL DEFAULT false`;
    await this.sql`
      CREATE TABLE IF NOT EXISTS jaunt_manifests (
        machine_id text NOT NULL REFERENCES jaunt_machines(id), seq integer NOT NULL,
        manifest jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (machine_id, seq)
      )
    `;
    await this.sql`ALTER TABLE jaunt_manifests ADD COLUMN IF NOT EXISTS mirrored boolean NOT NULL DEFAULT false`;
    await this.sql`ALTER TABLE jaunt_manifests ADD COLUMN IF NOT EXISTS label text`;
    await this.sql`ALTER TABLE jaunt_manifests ADD COLUMN IF NOT EXISTS rolled_back_from integer`;
    await this.sql`CREATE UNIQUE INDEX IF NOT EXISTS jaunt_manifest_label ON jaunt_manifests(machine_id, label)`;
    await this.sql`
      CREATE TABLE IF NOT EXISTS jaunt_chunks (
        machine_id text NOT NULL REFERENCES jaunt_machines(id), hash text NOT NULL,
        touched_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (machine_id, hash)
      )
    `;
    await this.sql`
      CREATE TABLE IF NOT EXISTS jaunt_manifest_chunks (
        machine_id text NOT NULL, seq integer NOT NULL, hash text NOT NULL,
        PRIMARY KEY (machine_id, seq, hash),
        FOREIGN KEY (machine_id, seq) REFERENCES jaunt_manifests(machine_id, seq) ON DELETE CASCADE
      )
    `;
    await this.sql`CREATE INDEX IF NOT EXISTS jaunt_manifest_chunks_lookup ON jaunt_manifest_chunks(machine_id, hash)`;
    await this.sql`
      CREATE TABLE IF NOT EXISTS jaunt_shares (
        id text PRIMARY KEY, machine_id text NOT NULL, seq integer NOT NULL, digest text NOT NULL, expires_at timestamptz NOT NULL,
        FOREIGN KEY (machine_id, seq) REFERENCES jaunt_manifests(machine_id, seq) ON DELETE CASCADE
      )
    `;
    await this.sql`CREATE INDEX IF NOT EXISTS jaunt_shares_checkpoint ON jaunt_shares(machine_id, seq, expires_at)`;
  }

  async create(owner: string, name: string, encrypted: boolean) {
    const id = "m_" + randomUUID().replaceAll("-", "");
    await this.sql`INSERT INTO jaunt_machines (id, owner, name, encrypted) VALUES (${id}, ${owner}, ${name}, ${encrypted})`;
    return { id };
  }

  async row(owner: string, id: string): Promise<MachineRow> {
    const [row] = await this.sql<MachineRow[]>`SELECT * FROM jaunt_machines WHERE id=${id} AND owner=${owner} AND deleted_at IS NULL`;
    if (!row) throw new HttpError(404, "Machine not found");
    return row;
  }

  async status(owner: string, id: string) { return status(await this.row(owner, id)); }

  async list(owner: string) {
    return (await this.sql<MachineRow[]>`
      SELECT * FROM jaunt_machines WHERE owner=${owner} AND deleted_at IS NULL ORDER BY created_at DESC
    `).map(status);
  }

  async manifest(owner: string, id: string, seq: number | "latest"): Promise<StoredManifest> {
    const row = await this.row(owner, id);
    const version = seq === "latest" ? row.seq : seq;
    if (version === null) throw new HttpError(404, "Machine has no checkpoint");
    const [result] = await this.sql<{manifest: StoredManifest}[]>`
      SELECT manifest FROM jaunt_manifests WHERE machine_id=${id} AND seq=${version}
    `;
    if (!result) throw new HttpError(404, "Checkpoint not found");
    return result.manifest;
  }

  async requireCheckpointObjects(id: string, seq: number, hashes: string[]) {
    const rows = await this.sql<{ hash: string }[]>`
      SELECT hash FROM jaunt_manifest_chunks WHERE machine_id=${id} AND seq=${seq} AND hash=ANY(${hashes}::text[])
    `;
    if (rows.length !== hashes.length) throw new HttpError(404, "Object is not part of this checkpoint");
  }

  async checkpoints(owner: string, id: string, label?: string): Promise<CheckpointInfo[]> {
    await this.row(owner, id);
    const rows = await this.sql<{ seq: number; label: string | null; created_at: Date; rolled_back_from: number | null }[]>`
      SELECT seq, label, created_at, rolled_back_from FROM jaunt_manifests
      WHERE machine_id=${id} AND (${label ?? null}::text IS NULL OR label=${label ?? null}) ORDER BY seq DESC
    `;
    return rows.map(({ seq, label, created_at, rolled_back_from }) => ({ seq, label, createdAt: created_at.toISOString(), rolledBackFrom: rolled_back_from }));
  }

  async createShare(owner: string, id: string, seq: number | "latest", digest: string, expiresAt: string) {
    const shareId = "s_" + randomUUID().replaceAll("-", "");
    return this.sql.begin(async (tx) => {
      const machine = await this.lock(tx, owner, id);
      if (!machine.encrypted) throw new HttpError(400, "Only encrypted checkpoints can be shared");
      const selected = seq === "latest" ? machine.seq : seq;
      const rows = await tx<{ seq: number }[]>`
        INSERT INTO jaunt_shares (id, machine_id, seq, digest, expires_at)
        SELECT ${shareId}, machine_id, seq, ${digest}, ${expiresAt} FROM jaunt_manifests WHERE machine_id=${id} AND seq=${selected}
        RETURNING seq
      `;
      if (!rows.length) throw new HttpError(404, "Checkpoint not found");
      return { id: shareId, seq: rows[0].seq };
    });
  }

  async sharedCheckpoint(id: string, digest: string) {
    const [checkpoint] = await this.sql<{ manifest: StoredManifest }[]>`
      SELECT j.manifest FROM jaunt_shares s
      JOIN jaunt_manifests j ON j.machine_id=s.machine_id AND j.seq=s.seq
      JOIN jaunt_machines m ON m.id=j.machine_id
      WHERE s.id=${id} AND s.digest=${digest} AND s.expires_at > now() AND m.deleted_at IS NULL
    `;
    if (!checkpoint) throw new HttpError(404, "Share is unavailable");
    return checkpoint.manifest;
  }

  async revokeShare(owner: string, machineId: string, id: string) {
    await this.row(owner, machineId);
    await this.sql`DELETE FROM jaunt_shares WHERE id=${id} AND machine_id=${machineId}`;
  }

  private async lock(tx: Tx, owner: string, id: string): Promise<MachineRow> {
    const [row] = await tx<MachineRow[]>`
      SELECT * FROM jaunt_machines WHERE id=${id} AND owner=${owner} AND deleted_at IS NULL FOR UPDATE
    `;
    if (!row) throw new HttpError(404, "Machine not found");
    return row;
  }

  private requireLease(row: MachineRow, leaseId: string) {
    if (row.lease_id !== leaseId || !row.expires_at || row.expires_at.getTime() <= Date.now()) {
      throw new HttpError(409, "Machine lease is no longer active");
    }
  }

  async lease(owner: string, id: string, condition: { seq: number | null; browser?: boolean } | { leaseId: string; recover?: boolean }, agentHost?: string) {
    return this.sql.begin(async (tx) => {
      const row = await this.lock(tx, owner, id);
      if ("leaseId" in condition) {
        this.requireLease(row, condition.leaseId);
        if (row.host_id !== (agentHost ?? null)) throw new HttpError(409, "This client cannot renew the current lease");
      } else {
        if (agentHost) throw new HttpError(403, "Host leases must be delegated");
        if (row.seq !== condition.seq) throw new HttpError(409, "Checkpoint changed while acquiring the lease");
        if (running(row)) {
          throw new HttpError(409, row.browser_guard && (row.expires_at?.getTime() ?? 0) <= Date.now()
            ? "Previous browser lease expired. Return to that tab or confirm it is closed before clearing the lease."
            : "Machine already has an active lease");
        }
      }
      const lease = makeLease();
      if ("leaseId" in condition && !condition.recover) lease.leaseId = condition.leaseId;
      const browser = "seq" in condition ? condition.browser === true : row.browser_guard;
      await tx`
        UPDATE jaunt_machines SET lease_id=${lease.leaseId}, expires_at=${lease.expiresAt},
          host_id=${agentHost ?? null}, browser_guard=${browser} WHERE id=${id}
      `;
      return lease;
    });
  }

  async handoff(owner: string, id: string, sourceId: string, seq: number, hostId: string | null, browser = false) {
    return this.sql.begin(async (tx) => {
      const row = await this.lock(tx, owner, id);
      this.requireLease(row, sourceId);
      if (row.seq !== seq) throw new HttpError(409, "Checkpoint changed during handoff");
      const lease = makeLease();
      await tx`UPDATE jaunt_machines SET lease_id=${lease.leaseId}, expires_at=${lease.expiresAt},
        host_id=${hostId}, browser_guard=${browser} WHERE id=${id}`;
      return lease;
    });
  }

  async rollback(owner: string, id: string, targetId: string, sourceId: string, hostId: string | null, browser = false) {
    return this.sql.begin(async (tx) => {
      const row = await this.lock(tx, owner, id);
      if (row.lease_id !== targetId) throw new HttpError(409, "Handoff lease changed");
      const { expiresAt } = makeLease();
      await tx`UPDATE jaunt_machines SET lease_id=${sourceId}, expires_at=${expiresAt}, host_id=${hostId},
        browser_guard=${browser} WHERE id=${id}`;
    });
  }

  async release(owner: string, id: string, leaseId: string) {
    await this.sql`
      UPDATE jaunt_machines SET lease_id=NULL, expires_at=NULL, host_id=NULL, browser_guard=false
      WHERE id=${id} AND owner=${owner} AND lease_id=${leaseId}
    `;
  }

  async recoverBrowser(owner: string, id: string) {
    await this.sql.begin(async (tx) => {
      const row = await this.lock(tx, owner, id);
      if (!row.browser_guard || !row.lease_id || (row.expires_at?.getTime() ?? 0) > Date.now()) {
        throw new HttpError(409, "There is no expired browser lease to recover");
      }
      await tx`UPDATE jaunt_machines SET lease_id=NULL, expires_at=NULL, host_id=NULL, browser_guard=false WHERE id=${id}`;
    });
  }

  async rememberUploads(owner: string, id: string, leaseId: string | undefined, hashes: string[]) {
    if (!hashes.length) return;
    await this.sql.begin(async (tx) => {
      const row = await this.lock(tx, owner, id);
      if (!leaseId && hashes.some((hash) => hash.startsWith("p_"))) throw new HttpError(400, "A lease is required for pack uploads");
      this.requireLease(row, leaseId ?? row.lease_id ?? "");
      await tx`
        INSERT INTO jaunt_chunks (machine_id, hash) SELECT ${id}, unnest(${hashes}::text[])
        ON CONFLICT (machine_id, hash) DO UPDATE SET touched_at=now()
      `;
    });
  }

  async publish(owner: string, id: string, leaseId: string, manifest: StoredManifest, hashes: string[], store: ChunkStore, publication: Publication = {}) {
    const validate = (row: MachineRow) => {
      this.requireLease(row, leaseId);
      if (manifest.parent !== row.seq || manifest.seq !== (row.seq ?? 0) + 1) throw new HttpError(409, "Latest checkpoint changed");
      const encrypted = manifest.format === "jaunt/2" || manifest.encryption.alg !== "none";
      if (encrypted !== row.encrypted || (manifest.format === "jaunt/1" && encrypted !== Boolean(manifest.tag))) {
        throw new HttpError(400, "Invalid checkpoint encryption");
      }
    };
    const checked = await this.row(owner, id);
    validate(checked);
    const referenced = checked.seq === null ? [] : await this.sql<{hash: string}[]>`
      SELECT hash FROM jaunt_manifest_chunks WHERE machine_id=${id} AND seq=${checked.seq}
    `;
    const prior = new Set(referenced.map(({ hash }) => hash));
    const newHashes = hashes.filter((hash) => !prior.has(hash));
    for (let offset = 0; offset < newHashes.length; offset += 24) {
      const present = await Promise.all(newHashes.slice(offset, offset + 24).map((hash) => store.exists(id, hash)));
      if (present.includes(false)) throw new HttpError(409, "Checkpoint references a missing chunk");
    }
    const next = await this.sql.begin(async (tx) => {
      validate(await this.lock(tx, owner, id));
      const { label, rollback } = publication;
      if (label && (await tx`SELECT 1 FROM jaunt_manifests WHERE machine_id=${id} AND label=${label}`).length) {
        throw new HttpError(409, "Checkpoint label already exists");
      }
      if (rollback) {
        const [origin] = await tx`SELECT 1 FROM jaunt_manifests WHERE machine_id=${id} AND seq=${rollback.fromSeq}`;
        if (!origin) throw new HttpError(404, "Rollback checkpoint not found");
        const objects = await tx<{ hash: string }[]>`SELECT hash FROM jaunt_manifest_chunks WHERE machine_id=${id} AND seq=${rollback.fromSeq}`;
        const expected = new Set(objects.map(({ hash }) => hash));
        if (hashes.length !== expected.size || hashes.some((hash) => !expected.has(hash))) throw new HttpError(409, "Rollback must reuse the selected checkpoint objects");
      }
      await tx`
        INSERT INTO jaunt_manifests (machine_id, seq, manifest, label, rolled_back_from)
        VALUES (${id}, ${manifest.seq}, ${tx.json(manifest)}, ${label ?? null}, ${rollback?.fromSeq ?? null})
      `;
      if (hashes.length) await tx`
        INSERT INTO jaunt_manifest_chunks (machine_id, seq, hash) SELECT ${id}, ${manifest.seq}, unnest(${hashes}::text[])
      `;
      await tx`
        UPDATE jaunt_machines SET seq=${manifest.seq}, last_save=now(),
          size=${manifest.format === "jaunt/1" ? manifest.memory.bytes : null} WHERE id=${id}
      `;
      if (!rollback) return undefined;
      const lease = { ...makeLease(), leaseId: rollback.nextLeaseId };
      await tx`UPDATE jaunt_machines SET lease_id=${lease.leaseId}, expires_at=${lease.expiresAt} WHERE id=${id}`;
      return lease;
    });
    await this.mirror(store, id, manifest).catch(() => undefined);
    return next;
  }

  private async mirror(store: ChunkStore, id: string, manifest: StoredManifest) {
    await store.putManifest(id, manifest);
    await this.sql`UPDATE jaunt_manifests SET mirrored=true WHERE machine_id=${id} AND seq=${manifest.seq}`;
  }

  async remove(owner: string, id: string) {
    await this.sql.begin(async (tx) => {
      const row = await this.lock(tx, owner, id);
      if (running(row)) throw new HttpError(409, "Stop the machine before deleting it");
      await tx`UPDATE jaunt_machines SET deleted_at=now() WHERE id=${id}`;
    });
  }

  async collect(store: ChunkStore, retentionDays: number) {
    const pending = await this.sql<{machine_id: string; manifest: StoredManifest}[]>`
      SELECT j.machine_id, j.manifest FROM jaunt_manifests j JOIN jaunt_machines m ON m.id=j.machine_id
      WHERE NOT j.mirrored AND m.deleted_at IS NULL ORDER BY j.created_at LIMIT 100
    `;
    for (const { machine_id, manifest } of pending) await this.mirror(store, machine_id, manifest).catch(() => undefined);
    const machines = await this.sql<{id: string}[]>`SELECT id FROM jaunt_machines ORDER BY id`;
    for (const { id } of machines) {
      await this.sql.begin(async (tx) => {
        const [row] = await tx<MachineRow[]>`SELECT * FROM jaunt_machines WHERE id=${id} FOR UPDATE`;
        if (!row || (row.deleted_at && row.deleted_at.getTime() > Date.now() - 3_600_000)) return;
        if (!row.deleted_at && running(row)) return;
        await tx`DELETE FROM jaunt_shares WHERE machine_id=${id} AND expires_at <= now()`;
        const removed = await tx<{seq: number}[]>`
          DELETE FROM jaunt_manifests AS j WHERE machine_id=${id} AND (
            ${Boolean(row.deleted_at)} OR (seq <> ${row.seq} AND label IS NULL AND created_at < now() - (${retentionDays}::integer * interval '1 day')
              AND NOT EXISTS (SELECT 1 FROM jaunt_shares s WHERE s.machine_id=j.machine_id AND s.seq=j.seq))
          ) RETURNING seq
        `;
        for (const { seq } of removed) await store.deleteManifest(id, seq);
        const chunks = await tx<{hash: string}[]>`
          DELETE FROM jaunt_chunks AS c WHERE c.machine_id=${id}
            AND c.touched_at < now() - interval '1 hour' AND NOT EXISTS (
              SELECT 1 FROM jaunt_manifest_chunks r WHERE r.machine_id=c.machine_id AND r.hash=c.hash
            ) RETURNING hash
        `;
        for (const { hash } of chunks) await store.deleteChunk(id, hash);
      });
    }
  }

  close() { return this.sql.end({ timeout: 5 }); }
}
