import { storedManifestSchema } from "@jauntsh/shared";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { checkSupport, createKernel, loadKernelModule } from "unkernel";
import { downloadCheckpoint } from "../packages/sdk/src/checkpoint.js";
import { ChunkCodec, wasmCodec } from "../packages/sdk/src/codec.js";
import { bundledRuntime } from "../packages/sdk/src/runtime.js";

const status = document.querySelector<HTMLParagraphElement>("#status")!;
const container = document.querySelector<HTMLElement>("#terminal")!;
const key = new URLSearchParams(location.hash.slice(1)).get("k");
const match = /^\/m\/([a-zA-Z0-9_-]+)\/?$/.exec(location.pathname);

async function restore(machineId: string, key: string, signal: AbortSignal) {
  const manifestUrl = "/m/" + machineId + "/manifest.json";
  const response = await fetch(manifestUrl, { signal });
  if (!response.ok) throw new Error("Checkpoint download failed (" + response.status + ")");
  const stored = storedManifestSchema.parse(await response.json());
  if (stored.machineId !== machineId || stored.format !== "jaunt/2") throw new Error("Checkpoint identity mismatch");
  const codec = await ChunkCodec.create(wasmCodec("/zstd.wasm"), key);
  const manifest = await codec.open(stored);
  if (manifest.unkernel.version !== bundledRuntime.version || manifest.distro) throw new Error("Unexpected checkpoint runtime or base disk");
  status.textContent = "Loading the Linux runtime…";
  const kernel = await loadKernelModule(new URL("/unkernel.wasm", location.href), { signal });
  let previousPercent = -1;
  const { snapshot, disks } = await downloadCheckpoint({
    api: {
      fetcher: fetch,
      async urls(operation, id, hashes) {
        if (operation !== "urls" || id !== machineId) throw new Error("Unexpected checkpoint object request");
        return Object.fromEntries(hashes.map((hash) => [hash, "/m/" + id + "/objects/" + hash]));
      },
    },
    codec, manifest, kernel, signal, runtime: bundledRuntime,
    report({ bytesDone, bytesTotal }) {
      const percent = bytesTotal ? Math.floor(100 * bytesDone / bytesTotal) : 0;
      if (percent !== previousPercent) status.textContent = "Reconstructing checkpoint… " + percent + "%";
      previousPercent = percent;
    },
  });
  const tty = snapshot.ttys?.[0];
  if (tty === undefined) throw new Error("The checkpoint has no saved shell");
  status.textContent = "Resuming the saved process…";
  const startup = new AbortController();
  const cancel = () => startup.abort(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  let vm: Awaited<ReturnType<typeof createKernel>> | undefined;
  try {
    signal.throwIfAborted();
    vm = await createKernel({
      kernel, restore: snapshot, cpus: manifest.unkernel.cpus, disks: disks.map(({ device }) => device), signal: startup.signal,
    });
    const shell = await vm.attach(tty);
    if (!shell) throw new Error("The checkpoint has no saved shell");
    return { vm, shell };
  } catch (error) {
    await vm?.stop();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function initialize() {
  if (!key || !match) {
    status.textContent = "Open the full Jaunt link, including the key after #.";
    return;
  }
  const support = await checkSupport();
  if (!support.ok) {
    status.textContent = "This browser cannot run the Linux guest. " + support.problems.join(" ");
    return;
  }
  status.textContent = "Opening the encrypted checkpoint…";
  const { vm, shell } = await restore(match[1], key, AbortSignal.timeout(90_000));
  const terminal = new Terminal({
    fontSize: 13, fontFamily: 'ui-monospace, Menlo, monospace', cursorBlink: true, scrollback: 1000,
    theme: { background: "#090f0c", foreground: "#d7f0dd", cursor: "#a9edc3" },
  });
  const fit = new FitAddon();
  const observer = new ResizeObserver(() => fit.fit());
  const stop = () => { void vm.stop(); };
  addEventListener("pagehide", stop, { once: true });
  try {
    terminal.loadAddon(fit);
    terminal.open(container);
    observer.observe(container);
    terminal.onData((data) => {
      void shell.write(data).catch(() => { status.textContent = "The restored shell no longer accepts input."; });
    });
    terminal.onResize(({ cols, rows }) => shell.resize(cols, rows));
    fit.fit();
    shell.resize(terminal.cols, terminal.rows);
    status.textContent = "Shell resumed.";
    const decoder = new TextDecoder();
    let output = "";
    let proved = false;
    for await (const bytes of shell.output) {
      terminal.write(bytes);
      if (proved) continue;
      output = (output + decoder.decode(bytes, { stream: true })).slice(-2048);
      proved = output.includes("Memory restored: jaunt-memory-8192") && output.includes("Disk restored: jaunt-disk-4096");
      if (proved) status.textContent = "The saved process recovered its memory and file.";
    }
  } finally {
    removeEventListener("pagehide", stop);
    observer.disconnect();
    terminal.dispose();
    await vm.stop();
  }
}

void initialize().catch((error: unknown) => {
  status.textContent = error instanceof Error ? error.message : String(error);
});
