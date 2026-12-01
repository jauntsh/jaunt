# Jaunt v0.1

Jaunt checkpoints a running unkernel machine and resumes it from a saved link.
A handoff carries the guest's process state, disk changes, and
detachable terminals. The source pauses during transfer. Active TCP connections
reconnect after restore.

Use Jaunt to share a prepared Linux repro, hand an agent's sandbox to a
maintainer, or continue an interactive session on another device. An owner
link opens the latest checkpoint. A share link opens a separate copy of the
checkpoint selected by its creator.

## Build and test

Use Node 24 or newer and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm exec playwright install chromium
pnpm test:browser
```

The default test suite uses real unkernel guests, PGlite over the PostgreSQL
wire protocol, and a separate local HTTP object store. Set
`JAUNT_TEST_DATABASE` to an isolated native PostgreSQL database to exercise
its connection pool. Playwright covers Node → Chromium and Chromium → Node.

```sh
JAUNT_BENCH=1 JAUNT_BENCH_DISTRO=alpine pnpm exec vitest run test/cli.test.ts -t benchmarks
```

That measures 256, 512, and 1024 MiB guests against local test storage paced
at 100 Mbit/s in each direction.
Set `JAUNT_BENCH_OUTPUT` to a file path for JSON results. Set
`JAUNT_BENCH_DENSE=1` to include a 256 MiB guest with 32 MiB of
incompressible tmpfs data. Reports cover elapsed time, bytes, and object counts.
To check a second
architecture on the same host, set `JAUNT_X64_NODE` to an x64 Node binary
and run the CLI tests from arm64 Node. To test two separate hosts, run
`pnpm test:cross-host` on the source with `JAUNT_API` and `JAUNT_TOKEN`
set. Run it on the target with the same configuration and the printed link
in `JAUNT_CROSS_HOST_LINK`. Use the link as a secret.

## Browser resume demo

`pnpm demo:build` captures a fresh 64 MiB Linux guest and bundles the browser
page and encrypted checkpoint into `demo/dist`. `pnpm demo:serve` serves the
demo on loopback. Append the path and key from `demo/.jaunt/share.txt` to the
printed origin, or to an HTTPS origin that forwards to the demo server.
The demo begins restoring when the link opens. The shell automatically prints
its saved memory marker and file. Each page loads its own copy of the same
synthetic checkpoint. The demo needs a JSPI-capable browser.

## Browser resume with S3

Run `pnpm build` and start the control plane with its PostgreSQL and S3
settings. Put it behind HTTPS. Replace the example origin in
[`infra/r2/cors.json`](infra/r2/cors.json) with the exact page origin and
apply the rule to the private bucket. Browser checkpoint downloads use
presigned GET URLs and **Save and stop** uses presigned PUT URLs with
`If-None-Match`. An external base image also needs browser CORS and HTTP
range support if its manifest contains a range index.

On the source, make a small single-CPU guest with the bundled base and stop
it at a checkpoint.

```sh
pnpm jaunt run --name phone-test --distro base --mem 64 --json
pnpm jaunt save phone-test --label before-phone --stop
pnpm jaunt browser-link phone-test
```

Open the browser link on another device to start restoring immediately. It
contains the machine key and a one-hour, machine-scoped session in its URL
fragment. Anyone with the full link can resume and save that machine during
that window, so keep it private. The regular machine link prompts for your
owner token and starts restoring after sign-in. Choose **Save and stop**
before switching devices to publish changes and release the lease.

The bundled page requires JSPI, the installed unkernel version, and a
single-CPU checkpoint with up to 256 MiB of Wasm memory. Start with a guest
without networking or host-specific devices. Capturing those devices
requires matching target integrations.

Run the S3 smoke test against an isolated private bucket. If given a CORS
origin, it checks signed GET and the PUT preflight. It removes its own test
objects after the round trip.

```sh
JAUNT_TEST_S3_BUCKET=your-test-bucket JAUNT_S3_REGION=eu-north-1 \
  JAUNT_TEST_S3_ORIGIN=https://jaunt.example pnpm test:s3
```

## Start the services

Set the following environment variables for `pnpm --filter @jaunt/server start`.

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string |
| `JAUNT_OWNER_TOKENS` | JSON mapping of owner names to generated API tokens |
| `JAUNT_BUCKET` | Private S3-compatible bucket |
| `JAUNT_S3_ENDPOINT` | S3-compatible endpoint, such as the account's R2 endpoint |
| `JAUNT_S3_REGION` | `auto` for R2 |
| `JAUNT_S3_ACCESS_KEY`, `JAUNT_S3_SECRET_KEY` | Bucket-scoped credentials |
| `JAUNT_CORS_ORIGINS` | Comma-separated origins of SDK web apps |
| `JAUNT_WEB_DIR` | Browser assets directory, `web/dist` in the workspace by default. Use `off` for API-only deployments. |
| `JAUNT_WEB_OBJECT_ORIGINS` | Optional comma-separated browser origins for S3 and HTTP base images. The default allows HTTPS origins. |
| `JAUNT_HOST_TOKENS` | Optional JSON list of `{ "id", "owner", "token" }` for manually registered hosts |

Use HTTPS in front of the API and configure the bucket's CORS rules with
[`infra/r2/cors.json`](infra/r2/cors.json).

Start a registered host with `pnpm --filter @jaunt/agent start` and set
`JAUNT_API`, `JAUNT_HOST_ID`, `JAUNT_HOST_TOKEN`, and `JAUNT_REGION`.
Each host is assigned to one owner and runs one machine in a worker. For
networked guests, set `JAUNT_GUEST_WISP` to a Wisp endpoint with an egress
policy. The agent additionally caps guest bytes and blocks port 25. Install
[`jaunt-reconnect`](infra/guest/jaunt-reconnect) on the guest's PATH to
renew DHCP and signal processes registered in `/run/jaunt-reconnect.d/*.pid`.

For EC2 provisioning, use the [launch template](infra/aws/launch-template.yaml),
[user data](infra/aws/user-data.sh), and [control-plane IAM policy](infra/aws/control-plane-policy.json).
Package the built agent with
`pnpm --filter @jaunt/agent deploy --prod --legacy .jaunt/agent-release`,
then archive the deploy directory contents for user data. Set
`JAUNT_AWS_ACCOUNT` and `JAUNT_EC2_REGIONS` on the server. The latter maps AWS
regions to `{ "launchTemplate": "lt-...", "identityCertificate": "PEM..." }`.
Use the corresponding AWS RSA certificate for the instance identity document.
An already registered idle host can accept a handoff without provisioning
another instance. Keep the cost of registered idle hosts in mind when sizing
an EC2 pool.

Keep previous unkernel releases installed as you upgrade the Jaunt default.
Set `JAUNT_RUNTIME_DIR` on each agent and CLI host that needs those
checkpoints. The agent artifact's default EC2 directory is
`/opt/jaunt/runtimes`. Install each permitted release under its exact version.

```sh
version=0.3.0-261129-61519ce
npm install --ignore-scripts --prefix "$JAUNT_RUNTIME_DIR/$version" "unkernel@$version"
```

The loader uses the installed package's encoder, decoder, and kernel image
for that version and caches those within its process. It validates the
package version, and unkernel validates the fingerprint when it restores.
Checkpoint metadata can only select a preinstalled runtime. Registry
installation is an operator step.

## CLI

```sh
node packages/cli/dist/index.js login --api https://api.jaunt.example
node packages/cli/dist/index.js run --name scratch --distro alpine --mem 512
node packages/cli/dist/index.js save scratch
node packages/cli/dist/index.js save scratch --label before-change
node packages/cli/dist/index.js share scratch --label before-change
node packages/cli/dist/index.js push scratch --region eu-west-1
node packages/cli/dist/index.js attach scratch
node packages/cli/dist/index.js pull scratch
```

Detach from a terminal with Ctrl+A, then D. The local guest keeps running in its
background process. To load a saved checkpoint elsewhere, power off the
local guest and run `jaunt resume '<full link>'` on the other host. Supply an
owner API token and use the exact link with its key fragment. The same link
tracks the machine's latest committed checkpoint.

`jaunt run --json` starts the guest without attaching a terminal.
`--no-encrypt` on `run` and `bench` requires `JAUNT_ALLOW_PLAINTEXT=1`
on the server.

A suspended or disconnected browser keeps exclusive ownership until its
guest stops. The SDK renews on visibility changes and stops a browser
guest on freeze or page exit. Listen for `lease-lost` to display the reason
and offer the last saved checkpoint. If a browser vanished before it
released an expired lease, close the old tab before running
`pnpm jaunt recover <id> --closed`.

## SDK

```ts
import { createKernel } from "unkernel/node";
import { CheckpointDisk, Jaunt } from "@jaunt/sdk";
import { nodeCodec, nodeKernel } from "@jaunt/sdk/node";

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
const { link } = await machine.save({ stop: true });
const restored = await jaunt.resumeMachine(link);
```

Use `machine.save({ label: "before-change" })` to name a checkpoint and
`machine.checkpoints()` to list history. Labels are unique per machine and
keep the referenced checkpoint past automatic history collection.
`machine.rollback({ label: "before-change" })` restores that checkpoint and
publishes a new head after restore succeeds. It works on a locally running
or stopped machine. If another host holds the lease, bring the machine back
or stop it there first.

`machine.share({ label: "before-change" })` returns a link pinned to that
encrypted checkpoint. It opens in the browser or via `jaunt.openShare(link)`.
Each recipient gets an independent, temporary guest copy. A share expires
after seven days by default. `machine.revokeShare(id)` blocks new downloads
through the grant. Previously issued S3 URLs can be used until they expire,
and a recipient can keep any bytes already downloaded.

In the browser, pass the browser `createKernel` factory and the compiled
unkernel WebAssembly module. Serve the zstd WebAssembly asset and pass its
URL as `wasmUrl` if the bundler relocates it. The SDK needs every writable
block device registered as a `CheckpointDisk`. For an HTTP-backed disk,
`describeImage` generates a content digest and a verified range index.
Apps that use external devices and host mounts supply the matching options
at restore time. Files in host mounts stay on that host.
The CLI and bundled cloud agent use a single guest CPU for portable disks.

## Checkpoint storage and leases

- Each machine has a separate object namespace. Jaunt hashes 64 KiB chunks
  for incremental saves and groups new chunks into immutable packs of up to
  8 MiB. A restore downloads each referenced pack once. Disk bases are
  referenced by digest and URL.
- Each encrypted pack record starts with a random 12-byte AES-GCM nonce,
  followed by its compressed ciphertext and the 16-byte authentication tag.
  An incremental save can reuse an existing encrypted pack record.
- New encrypted checkpoints use a `jaunt/2` envelope. Its cleartext fields
  identify the machine, sequence, parent, and exact unkernel build. The
  authenticated encrypted body contains the memory and disk layout,
  image URLs, and pack index. Terminal state is inside encrypted kernel
  chunks. The control plane sees opaque pack IDs separately for retention.
  Existing `jaunt/1` checkpoints still restore.
- The host agent receives the machine key in an envelope encrypted to its
  session key. The control plane signs direct uploads and downloads.
- PostgreSQL owns the compare-and-swap latest pointer. Immutable checkpoint
  versions are also written to object storage. Upload registration and
  collection lock the same machine row. A pack remains protected while
  a lease is active and for at least one hour after its last registration.
- The control plane accepts a `Coordinator`, `ChunkStore`, and optional
  `HostProvider`. The Postgres and S3 adapters share a conformance test with
  the local object fixture for signed object I/O, lease races, stale writers,
  and handoff recovery.
- A restore requires the matching kernel build, CPU count, and device
  configuration. Devices or mounts that need a host-specific integration
  require that integration at the destination.
