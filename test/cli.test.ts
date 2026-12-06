import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, stat, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { SqliteDatabase } from "@jauntsh/server";
import { fixture } from "./fixture.js";

const exec = promisify(execFile);
const cli = new URL("../packages/cli/dist/index.js", import.meta.url).pathname;

async function stopSocket(path: string) {
  await new Promise<void>((resolve) => {
    const req = request({ socketPath: path, path: "/stop", method: "POST" }, (res) => {
      res.resume();
      res.on("end", resolve);
    });
    req.on("error", () => resolve());
    req.end();
  });
}

it.each(["PostgreSQL", "SQLite"])("boots, saves, lists, resumes and removes through the CLI with %s", async (backend) => {
  const env = backend === "SQLite" ? await fixture({ db: new SqliteDatabase(":memory:") }) : await fixture();
  const dir = await mkdtemp(join(tmpdir(), "jaunt-cli-"));
  const run = async (...args: string[]) => JSON.parse((await exec(process.execPath, [cli, ...args, "--json"], {
    env: { ...process.env, JAUNT_API: env.apiUrl, JAUNT_TOKEN: env.token, JAUNT_CONFIG_DIR: dir }, timeout: 20_000,
  })).stdout);
  const state = async (id: string) => JSON.parse(await readFile(join(dir, "local", id + ".json"), "utf8")) as { socket: string };
  try {
    await run("login");
    expect((await stat(join(dir, "config.json"))).mode & 0o777).toBe(0o600);
    const { id } = await run("run", "--distro", "base", "--mem", "64", "--name", "smoke");
    const saved = await run("save", "smoke", "--label", "initial");
    expect(saved).toMatchObject({ seq: 1 });
    expect(saved.link).toContain(id + "#k=");
    expect(await run("ls")).toEqual([expect.objectContaining({ id, location: "local", seq: 1 })]);
    const share = await run("share", "smoke", "--label", "initial");
    expect(share).toMatchObject({ seq: 1, link: expect.stringContaining("/s/") });
    expect(await run("save", "smoke", "--stop")).toMatchObject({ seq: 2 });
    expect(await run("ls")).toEqual([expect.objectContaining({ id, location: "saved", seq: 2 })]);
    const browser = await run("browser-link", "smoke");
    const access = new URLSearchParams(new URL(browser.link).hash.slice(1));
    expect(access.get("b")).toMatch(/^browser\./);
    expect([browser.save, access.get("w")]).toEqual([false, null]);
    const writable = await run("browser-link", "smoke", "--save");
    expect([writable.save, new URLSearchParams(new URL(writable.link).hash.slice(1)).get("w")]).toEqual([true, "1"]);
    await expect(exec(process.execPath, [cli, "ls", "--json"], {
      env: { ...process.env, JAUNT_API: env.apiUrl, JAUNT_TOKEN: env.token, JAUNT_CONFIG_DIR: dir, JAUNT_NETWORK: "everything" },
    })).rejects.toMatchObject({ stderr: expect.stringContaining("JAUNT_NETWORK must be full, public or off") });
    expect(await run("resume", saved.link)).toMatchObject({ id });
    await stopSocket((await state(id)).socket);
    expect(await run("rm", id)).toMatchObject({ id, deleted: true });
    expect(await run("ls")).toEqual([]);
  } finally {
    for (const name of await readdir(join(dir, "local")).catch(() => [])) {
      if (name.endsWith(".sock")) await stopSocket(join(dir, "local", name));
    }
    await env.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

it.runIf(process.env.JAUNT_BENCH === "1")("benchmarks 256, 512 and 1024 MiB guests", async () => {
  const env = await fixture({ rateMbps: 100 });
  const rows = [];
  try {
    for (const mem of [256, 512, 1024]) {
      const result = await exec(process.execPath, [cli, "bench", "--distro", process.env.JAUNT_BENCH_DISTRO ?? "base", "--mem", String(mem), "--json"], {
        env: { ...process.env, JAUNT_API: env.apiUrl, JAUNT_TOKEN: env.token }, timeout: 50_000,
      });
      const row = JSON.parse(result.stdout);
      expect(row).toMatchObject({ memoryMiB: mem });
      expect(row.resumeMs).toBeGreaterThan(0);
      rows.push(row);
    }
    if (process.env.JAUNT_BENCH_DENSE === "1") {
      const { stdout } = await exec(process.execPath, [cli, "bench", "--distro", process.env.JAUNT_BENCH_DISTRO ?? "base",
        "--mem", "256", "--dirty-mib", "32", "--json"], {
        env: { ...process.env, JAUNT_API: env.apiUrl, JAUNT_TOKEN: env.token }, timeout: 65_000,
      });
      const dense = JSON.parse(stdout);
      expect(dense.initialObjects).toBeGreaterThan(1);
      expect(dense.initialObjects).toBeLessThan(12);
      expect(dense.incrementalUploadBytes).toBeLessThan(dense.initialUploadBytes / 2);
      rows.push(dense);
    }
    if (process.env.JAUNT_BENCH_OUTPUT) await writeFile(process.env.JAUNT_BENCH_OUTPUT, JSON.stringify(rows, null, 2) + "\n");
    else console.log(JSON.stringify(rows));
  } finally { await env.close(); }
}, 120_000);

it.runIf(Boolean(process.env.JAUNT_X64_NODE))("restores an arm64 Node checkpoint in an x64 Node process", async () => {
  const env = await fixture();
  const program = new URL("../bench/cross-host.mjs", import.meta.url).pathname;
  const config = { ...process.env, JAUNT_API: env.apiUrl, JAUNT_TOKEN: env.token };
  try {
    const captured = await exec(process.execPath, [program], { env: config, timeout: 25_000 });
    const link = captured.stdout.trim().split("\n").at(-1);
    expect(link).toContain("#k=");
    const restored = await exec(process.env.JAUNT_X64_NODE!, [program], {
      env: { ...config, JAUNT_CROSS_HOST_LINK: link }, timeout: 25_000,
    });
    expect(restored.stdout).toContain("Restored memory and disk on x64");
  } finally { await env.close(); }
}, 60_000);
