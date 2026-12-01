import assert from "node:assert/strict";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { CheckpointDisk, Jaunt } from "@jauntsh/sdk";
import { nodeCodec, nodeKernel } from "@jauntsh/sdk/node";
import { createKernel } from "unkernel/node";
import { fixture } from "../test/fixture.ts";
import { proof, ready } from "./proof.mjs";

const dist = new URL("./dist/", import.meta.url);
await mkdir(dist, { recursive: true });
const sdkRequire = createRequire(import.meta.resolve("@jauntsh/sdk"));
await Promise.all([
  copyFile(new URL("./index.html", import.meta.url), new URL("index.html", dist)),
  copyFile(new URL(import.meta.resolve("unkernel/unkernel.wasm")), new URL("unkernel.wasm", dist)),
  copyFile(new URL("../web/zstd.wasm", new URL("file://" + sdkRequire.resolve("@bokuweb/zstd-wasm"))), new URL("zstd.wasm", dist)),
  build({
    entryPoints: { app: fileURLToPath(new URL("./browser.ts", import.meta.url)) },
    outdir: fileURLToPath(dist), platform: "browser", format: "esm", bundle: true, minify: true,
  }),
]);

delete process.env.JAUNT_TEST_DATABASE;
const env = await fixture();
try {
  const kernel = await nodeKernel();
  const jaunt = new Jaunt({ apiUrl: env.apiUrl, token: env.token, kernel, createKernel, codec: nodeCodec });
  const disk = await CheckpointDisk.open({ kernel });
  const vm = await createKernel({ kernel, disks: [disk.device], cpus: 1, memoryMiB: 64 });
  try {
    const machine = await jaunt.attach(vm, { name: "Jaunt phone demo", disks: [disk] });
    const shell = await vm.spawn("sh", ["-c", proof], { detachable: true });
    const reader = shell.output.getReader();
    const decoder = new TextDecoder();
    try {
      let output = "";
      while (!output.includes(ready)) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Guest exited before reaching its checkpoint");
        output += decoder.decode(value, { stream: true });
      }
    } finally { reader.releaseLock(); }

    const saved = await machine.save({ stop: true });
    const manifest = env.manifests.get(machine.id + "/1");
    assert.equal(manifest?.format, "jaunt/2");
    const path = "m/" + machine.id;
    const files = new URL(path + "/", dist);
    const packs = new URL("objects/", files);
    await mkdir(packs, { recursive: true });
    await Promise.all([
      writeFile(new URL("manifest.json", files), JSON.stringify(manifest)),
      ...[...env.chunks].map(([key, bytes]) => {
        assert.match(key, new RegExp("^" + machine.id + "/p_[0-9a-f]{64}$"));
        return writeFile(new URL(key.split("/")[1], packs), bytes);
      }),
    ]);
    const link = "/" + path + new URL(saved.link).hash;
    await mkdir(new URL("./.jaunt/", import.meta.url), { recursive: true });
    await writeFile(new URL("./.jaunt/share.txt", import.meta.url), link + "\n", { mode: 0o600 });
    console.log("Captured a 64 MiB Linux guest as " + env.chunks.size + " encrypted pack(s)");
  } finally { vm.stop(); await vm.exited; }
} finally { await env.close(); }
