import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type { HostMessage, HostOperation } from "@jauntsh/shared";
import { HttpError } from "./db.js";

type Pending = { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

export class Host {
  publicKey = "";
  region = "";
  private allocated = false;
  idleSince = Date.now();
  lastSeen = Date.now();
  private readonly pending = new Map<string, Pending>();
  readonly streams = new Map<string, WebSocket>();
  constructor(readonly id: string, readonly owner: string, readonly socket: WebSocket) {}

  get occupied() { return this.allocated; }
  set occupied(occupied: boolean) {
    if (this.allocated && !occupied) this.idleSince = Date.now();
    this.allocated = occupied;
  }

  call<T>(operation: HostOperation, ms = 100_000): Promise<T> {
    if (!this.alive) return Promise.reject(new Error("Host disconnected"));
    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Host operation timed out"));
      }, ms);
      this.pending.set(requestId, { resolve: (result) => resolve(result as T), reject, timer });
      this.socket.send(JSON.stringify({ requestId, ...operation }), (error) => {
        if (error) this.reply({ type: "reply", requestId, error: "Host disconnected" });
      });
    });
  }

  send(operation: HostOperation) {
    if (this.alive) this.socket.send(JSON.stringify(operation));
  }

  get alive() { return this.socket.readyState === WebSocket.OPEN && Date.now() - this.lastSeen < 25_000; }

  reply(message: Extract<HostMessage, { type: "reply" }>) {
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    this.pending.delete(message.requestId);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  }

  close() {
    for (const [requestId] of this.pending) this.reply({ type: "reply", requestId, error: "Host disconnected" });
    for (const client of this.streams.values()) client.close(1011, "Host disconnected");
    this.streams.clear();
  }
}

export class Hosts {
  readonly items = new Map<string, Host>();

  choose(owner: string, region?: string): Host {
    const host = [...this.items.values()].find((item) =>
      item.owner === owner && item.alive && item.publicKey && !item.occupied && (!region || item.region === region));
    if (!host) throw new HttpError(503, "No available host in the selected region");
    return host;
  }

  get(owner: string, id: string | null): Host {
    const host = id ? this.items.get(id) : undefined;
    if (!host || host.owner !== owner || !host.alive) throw new HttpError(503, "Machine host is unavailable");
    return host;
  }
}
export type HostCredential = { id: string; token: string; owner: string };
export interface HostProvider {
  enroll(body: { document: string; signature: string }): Promise<HostCredential>;
  provision(owner: string, region?: string): Promise<string>;
  terminate(id: string): Promise<void>;
}
