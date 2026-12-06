# Jaunt

<p align="center">
  <img alt="A tiger drawn in characters keeps running while a share link sends encrypted copies of it to a teammate and a reader. Each copy reassembles mid-motion on the same frame as the original, then goes its own way" src="docs/assets/jaunt-share-tiger.webp">
</p>

**Checkpoint a running Linux machine and resume it from a link.**

Jaunt captures a guest’s memory, disk changes, and terminal state. Continue a shell on another device, roll back an agent sandbox, or share a checkpoint someone else can run.

[Try the browser demo](https://www.jaunt.sh/) · [Self-host Jaunt](docs/self-hosting.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/benchmark-dark.svg">
    <img alt="Bar chart: repeat saves upload 381 to 534 KiB, and restoring a 1 GiB idle Alpine guest takes 1.23 s including the download" src="docs/assets/benchmark-light.svg" width="760">
  </picture>
</p>

## Try it locally

Use Node.js 24+ and pnpm 10. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm demo:build
pnpm demo:serve
```

Append the path and fragment in `demo/.jaunt/share.txt` to the URL printed by the server. Open the full link in a browser with WebAssembly JSPI support. The resumed shell prints a variable from memory and a file from disk.

## CLI

Once your [Jaunt server](docs/self-hosting.md#start-the-server) is running, sign in with its owner token and start a small Linux guest.

```sh
pnpm jaunt login --api https://api.jaunt.example
pnpm jaunt run --name scratch --distro base --mem 64
```

In the guest shell, set `marker=still-here`. Press **Ctrl+A**, then **D** to detach. Save and stop the guest, then resume it here or from another host signed in as the same owner.

```sh
pnpm jaunt save scratch --label before-change --stop
pnpm jaunt resume '<full machine link>'
```

Run `echo "$marker"` in the restored shell to check that its state survived.

| Workflow | Command |
| --- | --- |
| Save while the guest keeps running | `pnpm jaunt save scratch` |
| Share an independent copy of a checkpoint | `pnpm jaunt share scratch --label before-change` |
| [Resume on a phone](docs/self-hosting.md#resume-in-a-browser) | `pnpm jaunt browser-link scratch` |
| Move to a [registered cloud host](docs/self-hosting.md#run-a-cloud-host) and back | `pnpm jaunt push scratch` / `pnpm jaunt pull scratch` |
| Reattach to a local or cloud terminal | `pnpm jaunt attach scratch` |

Machine links follow the latest committed checkpoint. Share links pin an immutable checkpoint and open a separate copy for each recipient. Treat the full link, including the key in its URL fragment, as a secret.

## TypeScript SDK

Use `@jauntsh/sdk` to checkpoint and restore an [unkernel](https://github.com/pithings/unkernel) guest.

```ts
import { CheckpointDisk, Jaunt } from "@jauntsh/sdk";
import { nodeCodec, nodeKernel } from "@jauntsh/sdk/node";
import { createKernel } from "unkernel/node";

const kernel = await nodeKernel();
const disk = await CheckpointDisk.open({ kernel });
const jaunt = new Jaunt({
  apiUrl: "https://api.jaunt.example",
  token: process.env.JAUNT_TOKEN!,
  createKernel,
  kernel,
  codec: nodeCodec,
});

const guest = await createKernel({ kernel, disks: [disk.device], cpus: 1 });
const machine = await jaunt.attach(guest, { name: "scratch", disks: [disk] });
const { link } = await machine.save({ label: "before-change", stop: true });
const restored = await jaunt.resumeMachine(link);
```

Use `machine.checkpoints()` to list saves, `machine.rollback({ label })` to restore one as the latest checkpoint, and `machine.share({ label })` to give someone a copy.

See the [SDK notes](docs/self-hosting.md#sdk-notes) for browser and disk setup.

## Benchmarks

Medians of three runs on an arm64 Mac with Node 24, with local object storage paced at 100 Mbit/s ([reproduce](docs/self-hosting.md#benchmarks)). *Repeat upload* is a second save with no deliberate changes. *Restore* is the Node SDK call, including the checkpoint download over that link; restores in a browser take different times.

| Alpine guest | First upload | Repeat upload | Restore |
| --- | ---: | ---: | ---: |
| 256 MiB, idle | 4.15 MiB | 381 KiB | 0.70 s |
| 1 GiB, idle | 4.74 MiB | 484 KiB | 1.23 s |
| 256 MiB, with 32 MiB of random data in RAM | 36.16 MiB | 534 KiB | 3.58 s |

Idle memory compresses well and random data doesn't, so the workload matters more than the guest's size.

## What survives a device switch

| | Uncommitted files | Running processes | Where it runs |
| --- | --- | --- | --- |
| Clone and rebuild | Lost unless pushed | Start over | Wherever you clone |
| SSH and tmux | Stay on that server | Reattach, same server only | One always-on server |
| **Jaunt** | **Come with the machine** | **Resume with the same PIDs and memory** | **Any compatible tab, device, or cloud host** |

The [round-trip test](test/checkpoint.test.ts#L200) checks that the resumed shell keeps its PID, a value held only in memory, and a file it wrote before the checkpoint.

The destination needs the same unkernel build and CPU count. Open TCP connections reset on restore, so applications reconnect. Files in host mounts stay on the original host.

## How it works

- **Runtime.** unkernel captures and restores Linux state. Restore requires a matching kernel build, CPU count, and device configuration.
- **Storage.** Jaunt compresses and encrypts checkpoints by default and uploads changed chunks to S3-compatible storage. The browser fetches checkpoint packs directly with presigned URLs.
- **Ownership.** PostgreSQL or SQLite tracks the latest checkpoint and the writer lease. The source pauses during a handoff. Applications re-establish TCP connections after restore.

## Development

```sh
pnpm test
pnpm exec playwright install chromium
pnpm test:browser
```

The test suite boots real Linux guests and exercises checkpoint, restore, and handoff. See the [integration tests and benchmarks](docs/self-hosting.md#integration-tests-and-benchmarks) for PostgreSQL, S3, and cross-host runs.
