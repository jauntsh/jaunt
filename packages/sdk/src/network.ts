import { NetStack } from "unkernel";
import type { KernelSnapshot, NetBackend } from "unkernel";

export type NetworkAccess = "full" | "public" | "off";

const notFound = (name: string) => Object.assign(new Error("No public address for " + name), { code: "ENOTFOUND" });

const blocked4: [number, number][] = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12],
  [0xc0000000, 24], [0xc0000200, 24], [0xc0586300, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24],
  [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
];

function ipv4(host: string): number | undefined {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) < 256)) return;
  return parts.reduce((value, part) => value * 256 + Number(part), 0);
}

const public4 = (value: number) => !blocked4.some(([base, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));

function ipv6(host: string): number[] | undefined {
  const address = host.replace(/^\[|\]$/g, "").split("%")[0];
  if (!address.includes(":") || !/^[0-9a-fA-F:.]+$/.test(address)) return;
  let text = address;
  const tail = text.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const value = ipv4(tail[1]);
    if (value === undefined) return;
    text = text.slice(0, -tail[1].length) + (value >>> 16).toString(16) + ":" + (value & 0xffff).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return;
  const parse = (part: string) => part ? part.split(":").map((group) => /^[0-9a-fA-F]{1,4}$/.test(group) ? parseInt(group, 16) : NaN) : [];
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return;
  const groups = [...head, ...Array<number>(halves.length === 2 ? fill : 0).fill(0), ...rest];
  return groups.some(Number.isNaN) ? undefined : groups;
}

/** True only for globally routable unicast addresses: never loopback, private, link-local (cloud metadata), CGNAT, multicast or reserved space. */
export function isPublicAddress(host: string): boolean {
  const v4 = ipv4(host);
  if (v4 !== undefined) return public4(v4);
  const groups = ipv6(host);
  if (!groups) return false;
  const embedded = groups[6] * 65_536 + groups[7];
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return public4(embedded);
  if (groups[0] === 0x2002) return public4(groups[1] * 65_536 + groups[2]);
  if ((groups[0] & 0xe000) !== 0x2000) return false;
  if (groups[0] === 0x2001 && (groups[1] === 0x0db8 || groups[1] < 0x0200)) return false;
  return !(groups[0] === 0x3fff && groups[1] < 0x1000);
}

/** A network that is present but unplugged: every connection is refused and every name is unknown. */
export function offlineBackend(): NetBackend {
  return {
    connect() { throw new Error("The network is off for this machine"); },
    lookup: async (name) => { throw notFound(name); },
  };
}

/** Wraps a backend that returns real addresses so the guest reaches only the public internet. */
export function publicOnly(inner: NetBackend): NetBackend {
  const deny = (host: string) => {
    if (!isPublicAddress(host)) throw new Error("Jaunt blocked a connection to a non-public address: " + host);
  };
  const backend: NetBackend = {
    connect(target, events) {
      deny(target.host);
      return inner.connect(target, events);
    },
    async lookup(name) {
      const addresses = (await inner.lookup(name)).filter(isPublicAddress);
      if (!addresses.length) throw notFound(name);
      return addresses;
    },
    close: () => inner.close?.(),
  };
  const udp = inner.udp?.bind(inner);
  if (udp) backend.udp = (target, events) => {
    deny(target.host);
    return udp(target, events);
  };
  const ping = inner.ping?.bind(inner);
  if (ping) backend.ping = async (host, timeoutMs) => isPublicAddress(host) && ping(host, timeoutMs);
  return backend;
}

export function macAddress(snapshot: KernelSnapshot): string | undefined {
  return snapshot.devices.network?.mac.map((byte) => byte.toString(16).padStart(2, "0")).join(":");
}

/** The network device a restored snapshot needs, with the access chosen: "off" restores networked machines unplugged. */
export function restoreNetwork(snapshot: KernelSnapshot, access: NetworkAccess, connect: () => NetBackend = offlineBackend) {
  const mac = macAddress(snapshot);
  if (!mac) return {};
  const backend = access === "off" ? offlineBackend() : access === "public" ? publicOnly(connect()) : connect();
  return { net: new NetStack({ backend, mac }) };
}
