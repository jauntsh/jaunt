import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";

const dist = new URL("./dist/", import.meta.url);
const share = (await readFile(new URL("./.jaunt/share.txt", import.meta.url), "utf8")).trim();
const machine = share.split("#")[0];
if (!/^\/m\/[a-zA-Z0-9_-]+$/.test(machine)) throw new Error("Invalid demo route. Run pnpm demo:build again.");
const objects = machine.slice(1) + "/objects/";
const routes = new Map([
  [machine, ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/unkernel.wasm", ["unkernel.wasm", "application/wasm"]],
  ["/zstd.wasm", ["zstd.wasm", "application/wasm"]],
  [machine + "/manifest.json", [machine.slice(1) + "/manifest.json", "application/json"]],
]);
for (const name of await readdir(new URL(objects, dist))) {
  if (/^p_[0-9a-f]{64}$/.test(name)) routes.set("/" + objects + name, [objects + name, "application/octet-stream"]);
}
const files = new Map(await Promise.all([...routes].map(async ([route, [path, contentType]]) => {
  const file = new URL(path, dist);
  return [route, { file, contentType, size: (await stat(file)).size }];
})));

const server = createServer((request, response) => {
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Robots-Tag", "noindex");
  response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self'; img-src 'self' blob: data:; base-uri 'none'; frame-ancestors 'none'");
  if (request.method !== "GET" && request.method !== "HEAD") return response.writeHead(405, { Allow: "GET, HEAD" }).end();
  const entry = files.get(request.url?.split("?")[0]);
  if (!entry) return response.writeHead(404).end();
  response.writeHead(200, { "Content-Type": entry.contentType, "Content-Length": entry.size, "Cache-Control": "no-store" });
  if (request.method === "HEAD") return response.end();
  void pipeline(createReadStream(entry.file), response).catch(() => response.destroy());
});

server.listen(Number(process.env.JAUNT_DEMO_PORT ?? 0), "127.0.0.1", () => {
  console.log("http://127.0.0.1:" + server.address().port);
});
