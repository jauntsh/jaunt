import { UNKERNEL_VERSION, idSchema, shareIdSchema } from "@jauntsh/shared";
import type { Manifest } from "@jauntsh/shared";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { checkSupport, createKernel, decodeSnapshot, encodeSnapshot, loadKernelModule } from "unkernel";
import type { KernelHandle, KernelSnapshot } from "unkernel";
import { ApiError, Jaunt } from "@jauntsh/sdk";
import type { Machine, Progress } from "@jauntsh/sdk";

const form = document.querySelector<HTMLFormElement>("#open")!;
const credential = document.querySelector<HTMLInputElement>("#token")!;
const resume = document.querySelector<HTMLButtonElement>("#resume")!;
const save = document.querySelector<HTMLButtonElement>("#save")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;
const panel = document.querySelector<HTMLElement>("#console")!;
const container = document.querySelector<HTMLElement>("#terminal")!;
const assets = "/assets/jaunt/";
const showError = (error: unknown) => { status.textContent = error instanceof Error ? error.message : String(error); };
const progressLabels: Record<Progress["phase"], string> = {
  snapshot: "Pausing guest",
  hash: "Preparing checkpoint",
  upload: "Uploading checkpoint",
  download: "Reconstructing checkpoint",
  restore: "Resuming guest",
};

type Guest = { kernel: KernelHandle; ttys: NonNullable<KernelSnapshot["ttys"]>; machine?: Machine };
type Access = { kind: "share"; link: string } | { kind: "session" | "owner"; machineId: string; key: string; token: string };

function progress({ phase, bytesDone, bytesTotal }: Progress) {
  const suffix = bytesTotal ? `… ${Math.floor(bytesDone / bytesTotal * 100)}%` : "…";
  status.textContent = progressLabels[phase] + suffix;
}

function validateCheckpoint(manifest: Manifest) {
  if (manifest.unkernel.version !== UNKERNEL_VERSION) throw new Error("This checkpoint requires unkernel " + manifest.unkernel.version);
  if (manifest.unkernel.memory64 || manifest.unkernel.cpus !== 1 || manifest.memory.bytes > 256 * 2 ** 20) {
    throw new Error("Browser resume supports single-CPU checkpoints with up to 256 MiB of Wasm memory.");
  }
}

async function initialize() {
  if (!globalThis.isSecureContext) throw new Error("Open this Jaunt link over HTTPS.");
  const fragment = new URLSearchParams(location.hash.slice(1));
  const key = fragment.get("k");
  if (!key) throw new Error("Open the full Jaunt link, including the key after #.");
  const support = await checkSupport();
  if (!support.ok) throw new Error("This browser cannot run the Linux guest. " + support.problems.join(" "));
  const [, kind, id] = location.pathname.split("/");
  if (kind === "s") {
    shareIdSchema.parse(id);
    if (!fragment.get("g")) throw new Error("Open the full Jaunt share link.");
    document.querySelector<HTMLElement>("#title")!.textContent = "Shared Linux checkpoint";
    await start({ kind: "share", link: location.href });
    return;
  }
  const machineId = idSchema.parse(id);
  const token = fragment.get("b");
  if (token) {
    await start({ kind: "session", machineId, key, token });
    return;
  }

  form.hidden = false;
  status.textContent = "Enter your owner token to resume this checkpoint.";

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (resume.disabled) return;
    resume.disabled = true;
    const token = credential.value.trim();
    credential.value = "";
    try {
      await start({ kind: "owner", machineId, key, token });
    } finally {
      form.hidden = false;
      resume.disabled = false;
    }
  };
}

async function start(access: Access) {
  const abort = new AbortController();
  const onPageHide = () => abort.abort();
  addEventListener("pagehide", onPageHide, { once: true });
  status.textContent = "Opening checkpoint…";
  try {
    const guest = await openGuest(access, abort.signal);
    await runTerminal(guest);
  } catch (error) {
    if (access.kind === "session" && error instanceof ApiError && error.status === 401) {
      status.textContent = "This browser link is no longer valid. Open a fresh browser link.";
      return;
    }
    showError(error);
  } finally {
    removeEventListener("pagehide", onPageHide);
  }
}

async function openGuest(access: Access, signal: AbortSignal): Promise<Guest> {
  const token = access.kind === "owner" ? await authorize(access.machineId, access.token, signal) : access.kind === "session" ? access.token : "";
  const jaunt = new Jaunt({
    apiUrl: location.origin, token, wasmUrl: assets + "zstd.wasm",
    async loadRuntime(version) {
      if (version !== UNKERNEL_VERSION) throw new Error("Unavailable runtime " + version);
      status.textContent = "Loading the Linux runtime…";
      const kernel = await loadKernelModule(new URL(assets + "unkernel.wasm", location.href), { signal });
      return { version, kernel, createKernel, decode: decodeSnapshot, encode: encodeSnapshot };
    },
  });
  const options = { validateCheckpoint, onProgress: progress, signal };
  if (access.kind === "share") return jaunt.openShare(access.link, options);
  const machine = await jaunt.resumeMachine(access.machineId, { ...options, key: access.key });
  return { kernel: machine.kernel!, ttys: machine.ttys, machine };
}

async function authorize(machineId: string, ownerToken: string, signal: AbortSignal) {
  status.textContent = "Authorizing browser session…";
  const owner = new Jaunt({ apiUrl: location.origin, token: ownerToken });
  const session = await owner.createBrowserSession(machineId, { signal });
  return session.token;
}

async function runTerminal({ kernel, ttys, machine }: Guest) {
  const stopGuest = () => { void kernel.stop(); };
  if (!machine) addEventListener("pagehide", stopGuest, { once: true });
  let closing = false;
  let saveTask: Promise<void> | undefined;
  const onLeaseLost = () => {
    closing = true;
    status.textContent = "The machine stopped after losing its lease. Reopen this link to resume the last saved checkpoint.";
  };
  try {
    const savedTty = ttys[0];
    const attached = savedTty ? await kernel.attach(savedTty) : undefined;
    const shell = attached ?? await kernel.spawn("sh", ["-i"], { detachable: true });
    const terminal = new Terminal({ fontSize: 13, theme: { background: "#090f0c", foreground: "#eff5f0" } });
    const fit = new FitAddon();
    const observer = new ResizeObserver(() => fit.fit());
    try {
      terminal.loadAddon(fit);
      panel.hidden = false;
      terminal.open(container);
      observer.observe(container);
      terminal.onData((data) => { void shell.write(data).catch(showError); });
      terminal.onResize(({ cols, rows }) => shell.resize(cols, rows));
      fit.fit();
      shell.resize(terminal.cols, terminal.rows);

      machine?.addEventListener("lease-lost", onLeaseLost, { once: true });
      form.hidden = true;
      save.hidden = !machine;
      save.disabled = false;
      status.textContent = machine ? "Machine running in this browser." : "Your copy is running. Changes last while this page is open.";
      save.onclick = () => {
        if (!machine) return;
        save.disabled = true;
        closing = true;
        saveTask = machine.save({ stop: true, onProgress: progress }).then((result) => {
          status.textContent = `Checkpoint ${result.seq} saved. Open your original link on another device to continue.`;
        }, (error) => {
          closing = false;
          showError(error);
          save.disabled = false;
        });
      };
      for await (const data of shell.output) await new Promise<void>((done) => terminal.write(data, done));
      if (!closing) status.textContent = "The Linux shell ended.";
    } catch (error) {
      if (!closing) showError(error);
    } finally {
      observer.disconnect();
      terminal.dispose();
      panel.hidden = true;
      save.hidden = true;
      save.onclick = null;
    }
  } finally {
    removeEventListener("pagehide", stopGuest);
    machine?.removeEventListener("lease-lost", onLeaseLost);
    await (machine ? machine.stop() : kernel.stop());
    await saveTask;
  }
}

void initialize().catch(showError);
