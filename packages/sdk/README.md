# @jauntsh/sdk

Checkpoint a running [unkernel](https://www.npmjs.com/package/unkernel) Linux
machine and resume it somewhere else: another browser tab, another device, or
a cloud host. Processes, memory and disk come along. Demo: [jaunt.sh](https://www.jaunt.sh).

```sh
npm i @jauntsh/sdk unkernel
```

Pass your server URL, owner token, and compiled unkernel module.

```ts
import { createKernel } from "unkernel";
import { CheckpointDisk, Jaunt } from "@jauntsh/sdk";

const jaunt = new Jaunt({ apiUrl, token, createKernel, kernel });
const disk = await CheckpointDisk.open({ kernel });
const vm = await createKernel({ kernel, disks: [disk.device], cpus: 1 });
const machine = await jaunt.attach(vm, { name: "dev", disks: [disk] });

const { link } = await machine.save({ stop: true });
const restored = await jaunt.resumeMachine(link);
```

With a configured cloud host, use `restored.moveToCloud()` to keep the guest
running remotely and `restored.bringBack()` to return it to this device.

In Node, import `nodeKernel` and `nodeCodec` from `@jauntsh/sdk/node`.

## Requirements

- A Jaunt server for `apiUrl` and `token`. There is no hosted API yet; run
  your own with [the self-hosting guide](https://github.com/jauntsh/jaunt/blob/main/docs/self-hosting.md).
  It stores checkpoints in your S3-compatible bucket (R2, S3, MinIO).
- A browser with WebAssembly JSPI (Chrome or Edge 137+) or Node 24+, as
  unkernel requires.
- The exact unkernel build a checkpoint was saved with, to restore it.

Checkpoints are encrypted with AES-256-GCM in the client; the key travels in
the link's `#fragment` and never reaches the server.

MIT · [github.com/jauntsh/jaunt](https://github.com/jauntsh/jaunt)
