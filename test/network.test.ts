import { describe, expect, it } from "vitest";
import { isPublicAddress, offlineBackend, publicOnly, restoreNetwork } from "@jauntsh/sdk";
import type { KernelSnapshot, NetBackend, NetConnection } from "unkernel";

const events = { onConnect() {}, onData() {}, onEnd() {}, onDrain() {}, onClose() {} };

function recorder(addresses: string[]) {
  const connected: string[] = [];
  const connection = { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 } satisfies NetConnection;
  const backend: NetBackend = {
    connect(target) { connected.push(target.host); return connection; },
    lookup: async () => addresses,
  };
  return { backend, connected };
}

describe("guest network policy", () => {
  it("accepts only globally routable addresses", () => {
    for (const host of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "::ffff:1.1.1.1", "2002:0101:0101::1"]) {
      expect(isPublicAddress(host), host).toBe(true);
    }
    for (const host of [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.127.255.255",
      "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.1", "203.0.113.9", "::1", "::", "fe80::1", "fd00::1",
      "fc00::1", "ff02::1", "::ffff:169.254.169.254", "::ffff:10.0.0.1", "2002:0a00:0001::1", "2001:db8::1", "2001::1",
      "64:ff9b::a9fe:a9fe", "localhost", "metadata.google.internal", "1.2.3", "01.2.3.4", "256.1.1.1", "1:2:3",
    ]) {
      expect(isPublicAddress(host), host).toBe(false);
    }
  });

  it("filters lookups and refuses connections to non-public addresses", async () => {
    const { backend, connected } = recorder(["10.0.0.5", "1.1.1.1", "169.254.169.254"]);
    const guarded = publicOnly(backend);
    expect(await guarded.lookup("mixed.example")).toEqual(["1.1.1.1"]);
    expect(() => guarded.connect({ host: "169.254.169.254", port: 80 }, events)).toThrow("non-public");
    expect(() => guarded.connect({ host: "127.0.0.1", port: 22 }, events)).toThrow("non-public");
    guarded.connect({ host: "1.1.1.1", port: 443 }, events);
    expect(connected).toEqual(["1.1.1.1"]);
    await expect(publicOnly(recorder(["192.168.0.10"]).backend).lookup("router.lan")).rejects.toMatchObject({ code: "ENOTFOUND" });
  });

  it("keeps a networked snapshot restorable with the network off", async () => {
    const offline = offlineBackend();
    expect(() => offline.connect({ host: "1.1.1.1", port: 443 }, events)).toThrow("network is off");
    await expect(offline.lookup("example.com")).rejects.toMatchObject({ code: "ENOTFOUND" });
    const snapshot = { devices: { network: { mac: [0x52, 0x54, 0, 0x12, 0x34, 0x99] } } } as unknown as KernelSnapshot;
    expect(restoreNetwork(snapshot, "off").net).toBeDefined();
    expect(restoreNetwork({ devices: {} } as unknown as KernelSnapshot, "public")).toEqual({});
  });
});
