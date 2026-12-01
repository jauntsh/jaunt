import { test, expect } from "@playwright/test";
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { CheckpointDisk, Jaunt } from "@jauntsh/sdk";
import { nodeCodec, nodeKernel } from "@jauntsh/sdk/node";
import { createKernel } from "unkernel/node";
import { fixture } from "../fixture.js";

let env: Awaited<ReturnType<typeof fixture>>;
let app: ReturnType<typeof createServer>;
let kernel: WebAssembly.Module;
let jaunt: Jaunt;
const pageUrl = "http://127.0.0.1:4173";

test.beforeAll(async () => {
  env = await fixture();
  kernel = await nodeKernel();
  jaunt = new Jaunt({ apiUrl: env.apiUrl, token: env.token, codec: nodeCodec, createKernel, kernel });
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./browser.ts", import.meta.url))],
    format: "esm", platform: "browser", bundle: true, write: false,
  });
  const sdkRequire = createRequire(import.meta.resolve("@jauntsh/sdk"));
  const codecWasm = new URL("../web/zstd.wasm", "file://" + sdkRequire.resolve("@bokuweb/zstd-wasm"));
  const [wasm, zstd] = await Promise.all([
    readFile(new URL(import.meta.resolve("unkernel/unkernel.wasm"))), readFile(codecWasm),
  ]);
  app = createServer((req, res) => {
    if (req.url === "/") res.writeHead(200, { "content-type": "text/html" }).end('<script type="module" src="/test.js"></script>');
    else if (req.url === "/test.js") res.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0].contents);
    else if (req.url === "/unkernel.wasm" || req.url === "/zstd.wasm") res.writeHead(200, { "content-type": "application/wasm" }).end(req.url === "/zstd.wasm" ? zstd : wasm);
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => app.listen(4173, "127.0.0.1", resolve));
});

test.afterAll(async () => {
  if (app) await new Promise<void>((resolve) => app.close(() => resolve()));
  await env?.close();
});

test("Node captures memory and disk and Chromium resumes the process", async ({ page }) => {
  const disk = await CheckpointDisk.open({ kernel });
  const vm = await createKernel({ kernel, disks: [disk.device], memoryMiB: 64 });
  const machine = await jaunt.attach(vm, { name: "node checkpoint", disks: [disk] });
  try {
    const shell = await vm.spawn("sh", ["-c", "ram=node-memory; echo node-disk >/data/location; sync; echo READY; read answer; echo \"$ram $(cat /data/location) $answer\""], { detachable: true });
    const reader = shell.output.getReader();
    let output = "";
    while (!output.includes("READY")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Source shell exited");
      output += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const { link } = await machine.save({ stop: true });
    await page.goto(pageUrl);
    await page.waitForFunction(() => typeof window.restoreJaunt === "function");
    const result = await page.evaluate(({ apiUrl, token, link }) => window.restoreJaunt(apiUrl, token, link),
      { apiUrl: env.apiUrl, token: env.token, link });
    expect(result).toContain("node-memory node-disk browser-restored");
  } finally { await machine.stop(); }
});

test("Chromium captures a checkpoint and Node restores it after the tab closes", async ({ page }) => {
  await page.goto(pageUrl);
  await page.waitForFunction(() => typeof window.captureJaunt === "function");
  const { link } = await page.evaluate(({ apiUrl, token }) => window.captureJaunt(apiUrl, token),
    { apiUrl: env.apiUrl, token: env.token });
  await page.close();
  const machine = await jaunt.resumeMachine(link);
  try {
    const shell = await machine.kernel!.attach(machine.ttys[0]);
    await shell!.write("node-restored\n");
    let output = "";
    for await (const bytes of shell!.output) output += new TextDecoder().decode(bytes);
    expect(output).toContain("browser-memory browser-disk node-restored");
  } finally { await machine.stop(); }
});
