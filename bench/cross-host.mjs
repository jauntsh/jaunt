import assert from "node:assert/strict";
import { CheckpointDisk, Jaunt } from "@jauntsh/sdk";
import { nodeCodec, nodeKernel } from "@jauntsh/sdk/node";
import { createKernel } from "unkernel/node";

const { JAUNT_API: apiUrl, JAUNT_TOKEN: token, JAUNT_CROSS_HOST_LINK: link } = process.env;
if (!apiUrl || !token) throw new Error("Set JAUNT_API and JAUNT_TOKEN");
const kernel = await nodeKernel();
const jaunt = new Jaunt({ apiUrl, token, kernel, codec: nodeCodec, createKernel });
if (link) {
  const machine = await jaunt.resumeMachine(link);
  try {
    const shell = await machine.kernel.attach(machine.ttys[0]);
    await shell.write("verify\n");
    let output = "";
    for await (const bytes of shell.output) output += new TextDecoder().decode(bytes);
    assert.match(output, /cross-host-memory cross-host-disk/);
    console.log("Restored memory and disk on " + process.arch);
  } finally { await machine.stop(); }
} else {
  const disk = await CheckpointDisk.open({ kernel });
  const vm = await createKernel({ kernel, disks: [disk.device], cpus: 1, memoryMiB: 64 });
  const machine = await jaunt.attach(vm, { name: "cross-host-" + process.arch, disks: [disk] });
  try {
    const shell = await vm.spawn("sh", ["-c", 'ram=cross-host-memory; echo cross-host-disk >/data/proof; sync; echo READY; read answer; echo "$ram $(cat /data/proof)"'], { detachable: true });
    const reader = shell.output.getReader();
    let output = "";
    while (!output.includes("READY")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Source process ended before its checkpoint");
      output += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const saved = await machine.save({ stop: true });
    console.log(saved.link);
  } finally { await machine.stop(); }
}
