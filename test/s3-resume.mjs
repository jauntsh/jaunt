import assert from "node:assert/strict";
import { fixture } from "./fixture.ts";
import { verifyBackendContract } from "./backend-contract.ts";
import { s3Store } from "@jauntsh/server";
import { CheckpointDisk, Jaunt } from "@jauntsh/sdk";
import { nodeCodec, nodeKernel } from "@jauntsh/sdk/node";
import { createKernel } from "unkernel/node";

const bucket = process.env.JAUNT_TEST_S3_BUCKET;
if (!bucket) throw new Error("Set JAUNT_TEST_S3_BUCKET to a private test bucket");
const store = s3Store({
  bucket, endpoint: process.env.JAUNT_S3_ENDPOINT,
  region: process.env.JAUNT_S3_REGION ?? process.env.AWS_REGION ?? "us-east-1",
});

const packs = new Set();
const sequences = new Set();
const env = await fixture({ web: true, storage: {
  ...store,
  signPut(machine, pack) { packs.add(pack); return store.signPut(machine, pack); },
  putManifest(machine, manifest) { sequences.add(manifest.seq); return store.putManifest(machine, manifest); },
} });
let machine;
let target;
const signal = AbortSignal.timeout(90_000);

async function read(shell, marker) {
  const reader = shell.output.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (!output.includes(marker)) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) throw new Error("Terminal ended before " + marker);
      output += decoder.decode(value, { stream: true });
    }
    return output;
  } finally { signal.removeEventListener("abort", cancel); reader.releaseLock(); }
}

try {
  await verifyBackendContract(env.db, store);
  const kernel = await nodeKernel();
  const settings = { apiUrl: env.apiUrl, createKernel, kernel, codec: nodeCodec };
  const owner = new Jaunt({ ...settings, token: env.token });
  const disk = await CheckpointDisk.open({ kernel });
  const source = await createKernel({ kernel, disks: [disk.device], memoryMiB: 64 });
  try { machine = await owner.attach(source, { name: "S3 browser smoke", disks: [disk], signal }); }
  catch (error) { await source.stop(); throw error; }
  const shell = await source.spawn("sh", ["-c", [
    "ram=from-memory", "echo from-disk >/data/proof", "sync", "echo READY",
    'read answer; echo "$ram $(cat /data/proof) $answer"', 'exec sh -i',
  ].join("\n")], { detachable: true });
  await read(shell, "READY");
  const { link, seq } = await machine.save({ stop: true, signal });
  assert.ok(packs.size > 0);
  assert.match((await fetch(link, { signal })).headers.get("content-type"), /text\/html/);
  const { token } = await owner.createBrowserSession(machine.id, { signal });
  const browser = new Jaunt({ ...settings, token, browserLease: true });
  const origin = process.env.JAUNT_TEST_S3_ORIGIN;
  if (origin) {
    const [pack] = packs;
    const urls = await browser.api.urls("urls", machine.id, [pack], signal, undefined, seq);
    const response = await fetch(urls[pack], { headers: { origin }, signal });
    assert.equal(response.status, 200);
    assert.ok([origin, "*"].includes(response.headers.get("access-control-allow-origin")));
    await response.body?.cancel();
    const [upload] = packs;
    const preflight = await fetch(await store.signPut(machine.id, upload), {
      method: "OPTIONS", signal,
      headers: { origin, "access-control-request-method": "PUT", "access-control-request-headers": "if-none-match" },
    });
    assert.ok(preflight.ok, "S3 PUT preflight failed");
    assert.ok([origin, "*"].includes(preflight.headers.get("access-control-allow-origin")));
  }
  target = await browser.resumeMachine(link, { signal });
  await assert.rejects(owner.resumeMachine(link, { signal }), { status: 409 });
  const restored = await target.kernel.attach(target.ttys[0]);
  await restored.write("from-browser\n");
  await read(restored, "from-memory from-disk from-browser");
  assert.equal((await target.kernel.exec("sh", ["-c", "echo returned >/data/return"])).exitCode, 0);
  assert.equal((await target.save({ stop: true, signal })).seq, seq + 1);
  target = await owner.resumeMachine(link, { signal });
  assert.equal((await target.kernel.exec("cat", ["/data/return"])).stdout.trim(), "returned");
  console.log("S3 round trip passed for RAM, disk, browser lease, and return checkpoint" + (origin ? ", including browser CORS" : ""));
} finally {
  try {
    await target?.stop();
    await machine?.stop();
    if (machine) {
      const failures = (await Promise.allSettled([
        ...[...packs].map((pack) => store.deleteChunk(machine.id, pack)),
        ...[...sequences].map((seq) => store.deleteManifest(machine.id, seq)),
      ])).filter((result) => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(({ reason }) => reason), "S3 smoke cleanup failed");
    }
  } finally { await env.close(); }
}
