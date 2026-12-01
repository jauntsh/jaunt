import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const dist = new URL("./dist/", import.meta.url);
const sdkRequire = createRequire(import.meta.resolve("@jauntsh/sdk"));
await mkdir(dist, { recursive: true });
await Promise.all([
  copyFile(new URL("./index.html", import.meta.url), new URL("index.html", dist)),
  copyFile(new URL(import.meta.resolve("unkernel/unkernel.wasm")), new URL("unkernel.wasm", dist)),
  copyFile(new URL("../web/zstd.wasm", pathToFileURL(sdkRequire.resolve("@bokuweb/zstd-wasm"))), new URL("zstd.wasm", dist)),
  build({
    entryPoints: { app: fileURLToPath(new URL("./browser.ts", import.meta.url)) },
    outdir: fileURLToPath(dist), platform: "browser", format: "esm", bundle: true, minify: true,
  }),
]);
