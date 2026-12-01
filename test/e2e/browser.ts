import { CheckpointDisk, Jaunt } from "@jauntsh/sdk";
import { createKernel, loadKernelModule } from "unkernel";

declare global {
  interface Window {
    captureJaunt(apiUrl: string, token: string): Promise<{ link: string }>;
    restoreJaunt(apiUrl: string, token: string, link: string): Promise<string>;
  }
}

async function setup(apiUrl: string, token: string) {
  const kernel = await loadKernelModule(new URL("/unkernel.wasm", location.href));
  return { kernel, jaunt: new Jaunt({ apiUrl, token, kernel, createKernel, wasmUrl: "/zstd.wasm" }) };
}

async function read(shell: Awaited<ReturnType<Awaited<ReturnType<typeof createKernel>>["spawn"]>>, pattern: RegExp) {
  const reader = shell.output.getReader();
  const decoder = new TextDecoder();
  let content = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Terminal closed before " + pattern);
      content += decoder.decode(value, { stream: true });
      if (pattern.test(content)) return content;
    }
  } finally { reader.releaseLock(); }
}

window.captureJaunt = async (apiUrl, token) => {
  const { kernel, jaunt } = await setup(apiUrl, token);
  const disk = await CheckpointDisk.open({ kernel });
  const vm = await createKernel({ kernel, disks: [disk.device], cpus: 1, memoryMiB: 64 });
  const machine = await jaunt.attach(vm, { name: "browser checkpoint", disks: [disk] });
  try {
    const shell = await vm.spawn("sh", ["-c", [
      "ram=browser-memory", "echo browser-disk >/data/location", "sync", "echo READY",
      "read answer", 'echo "$ram $(cat /data/location) $answer"',
    ].join("\n")], { detachable: true });
    await read(shell, /READY/);
    return await machine.save({ stop: true });
  } finally { await machine.stop(); }
};

window.restoreJaunt = async (apiUrl, token, link) => {
  const { jaunt } = await setup(apiUrl, token);
  const machine = await jaunt.resumeMachine(link);
  try {
    const shell = await machine.kernel!.attach(machine.ttys[0]);
    if (!shell) throw new Error("No saved shell");
    await shell.write("browser-restored\n");
    return await read(shell, /node-memory node-disk browser-restored/);
  } finally { await machine.stop(); }
};
