# Self-hosting Jaunt

The Jaunt server manages machine metadata and leases in PostgreSQL or SQLite. It stores checkpoints in a private S3-compatible bucket. Add a host agent if you want to move a running guest to another host.

## Start the server

Use Node.js 24+ and pnpm 10. Run `pnpm install --frozen-lockfile` and `pnpm build` from the repository root.

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. Set this or `JAUNT_SQLITE_PATH`. |
| `JAUNT_SQLITE_PATH` | Absolute path to a SQLite file on a persistent local volume |
| `JAUNT_OWNER_TOKENS` | JSON mapping of owner names to generated API tokens |
| `JAUNT_BUCKET` | Private S3-compatible bucket |
| `JAUNT_S3_REGION` | Bucket region. Use `auto` for R2. |
| `JAUNT_S3_ENDPOINT` | Custom S3 endpoint, such as the account’s R2 endpoint |
| `JAUNT_S3_ACCESS_KEY`, `JAUNT_S3_SECRET_KEY` | Bucket-scoped credentials when supplying keys explicitly |
| `JAUNT_CORS_ORIGINS` | Comma-separated origins of SDK web apps |
| `JAUNT_WEB_DIR` | Browser assets directory. Defaults to `web/dist`. Use `off` for API-only deployments. |
| `JAUNT_WEB_OBJECT_ORIGINS` | Optional comma-separated S3 and HTTP base-image origins. HTTPS origins are allowed by default. |
| `JAUNT_HOST_TOKENS` | Optional JSON list of `{ "id", "owner", "token" }` for manually registered hosts |

SQLite works with a single control-plane instance on persistent local disk. To use it, create the parent directory and set `JAUNT_SQLITE_PATH` in place of `DATABASE_URL`. Both backends use the same object storage settings.

```sh
mkdir -p .jaunt
export JAUNT_SQLITE_PATH="$PWD/.jaunt/jaunt.sqlite"
```

Start the server after setting the environment variables for your deployment.

```sh
pnpm --filter @jauntsh/server start
```

The server listens on `127.0.0.1:8787` by default. Put it behind HTTPS and configure the bucket’s CORS policy using [the example](../infra/r2/cors.json). Replace the example origin with the exact origin serving the browser page.

The CLI prompts for the owner token on `jaunt login`. For scripts, set `JAUNT_API` and `JAUNT_TOKEN`. Use the same HTTPS API origin on each host.

The `--no-encrypt` option on `run` and `bench` requires `JAUNT_ALLOW_PLAINTEXT=1` on the server.

## Resume in a browser

From a host signed in to your server, start a single-CPU guest using the bundled base and save it.

```sh
pnpm jaunt run --name phone-test --distro base --mem 64 --json
pnpm jaunt save phone-test --label before-phone --stop
pnpm jaunt browser-link phone-test
```

Open the full browser link to start restoring. It contains the machine key and a one-hour, machine-scoped session that lets the holder resume and save. Regular machine links prompt for an owner token.

Use **Save and stop** in the browser to publish changes and release the lease. Downloads use presigned GET URLs, and uploads use presigned PUT URLs with `If-None-Match`.

External base images need CORS. If the manifest includes a range index, the image server must support HTTP range requests.

The browser needs WebAssembly JSPI and a compatible unkernel build. The bundled page supports single-CPU checkpoints with up to 256 MiB of Wasm memory. Start with a guest using the bundled disk and no host-specific devices or networking.

A browser guest holds the writer lease until it stops. The SDK renews the lease on visibility changes and stops the guest on freeze or page exit. Listen for `lease-lost` to show the reason and offer the last saved checkpoint.

If a browser vanished with an expired lease, close the old tab before running `pnpm jaunt recover <id> --closed`.

## Run a cloud host

Set `JAUNT_API`, `JAUNT_HOST_ID`, `JAUNT_HOST_TOKEN`, and `JAUNT_REGION` on a registered host.

```sh
pnpm --filter @jauntsh/agent start
```

Each host is assigned to one owner and runs one machine in a worker. For networked guests, set `JAUNT_GUEST_WISP` to a Wisp endpoint with an egress policy. The agent caps guest bytes and blocks port 25.

Install [`jaunt-reconnect`](../infra/guest/jaunt-reconnect) on the guest’s PATH to renew DHCP and signal processes registered in `/run/jaunt-reconnect.d/*.pid`. The CLI and bundled agent use a single guest CPU for portable disks.

### Provision EC2 hosts

Use the [launch template](../infra/aws/launch-template.yaml), [user data](../infra/aws/user-data.sh), and [control-plane IAM policy](../infra/aws/control-plane-policy.json).

```sh
pnpm --filter @jauntsh/agent deploy --prod --legacy .jaunt/agent-release
```

Archive the deploy directory’s contents for user data. Set `JAUNT_AWS_ACCOUNT` and `JAUNT_EC2_REGIONS` on the server. The latter maps regions to `{ "launchTemplate": "lt-...", "identityCertificate": "PEM..." }`.

Use the AWS RSA certificate for the instance identity document for each region. Jaunt can reuse an idle registered host for a handoff. Pass `--region` to `pnpm jaunt push` to choose a configured region.

### Restore older checkpoints

Keep previous unkernel releases installed on hosts that restore their checkpoints. Set `JAUNT_RUNTIME_DIR` on the CLI and agent hosts. The EC2 agent artifact defaults to `/opt/jaunt/runtimes`.

```sh
version=0.3.0-261129-61519ce
npm install --ignore-scripts --prefix "$JAUNT_RUNTIME_DIR/$version" "unkernel@$version"
```

The loader validates the installed package version and unkernel validates the runtime fingerprint during restore. Checkpoint metadata can only select a preinstalled runtime.

## SDK notes

Register every writable block device as a `CheckpointDisk`. For HTTP-backed disks, use `describeImage` to generate a digest and verified range index. Supply matching configuration for external devices and host mounts at restore time.

Host-mounted files stay on the original host.

In the browser, pass the browser `createKernel` factory and compiled unkernel WebAssembly module. Serve the zstd WebAssembly asset and set `wasmUrl` if your bundler relocates it.

Checkpoint labels are unique within a machine and protect their checkpoints from history collection. Rollback restores a checkpoint and publishes it as a new head. Stop the machine or bring it back first if a different host owns the lease.

Share links open in the browser or via `jaunt.openShare(link)` and expire after seven days by default. `machine.revokeShare(id)` blocks new downloads. Existing signed URLs work until they expire.

## Checkpoint storage

- Jaunt hashes 64 KiB chunks for incremental saves and groups new chunks into immutable packs up to 8 MiB. A restore downloads each referenced pack once. External disk bases are referenced by digest and URL.
- Pack records use AES-GCM with a fresh nonce per record. Incremental saves can reuse encrypted records. Terminal state is inside encrypted kernel chunks.
- The encrypted manifest body contains memory and disk layout, image URLs, and the pack index. The cleartext envelope identifies the machine, checkpoint sequence, parent, and runtime build.
- The host agent receives the machine key in an envelope encrypted to its session key. The control plane signs direct uploads and downloads.
- The coordinator updates the latest pointer only when the writer lease and previous head match. PostgreSQL locks the machine row. SQLite uses an immediate write transaction. An active lease and recent uploads protect packs from collection.
- The server accepts a `Coordinator`, `ChunkStore`, and optional `HostProvider`. The shared backend tests cover signed object I/O, lease races, stale writers, and failed handoffs.

## Integration tests and benchmarks

`pnpm test` exercises both coordinators with a local HTTP object store. PostgreSQL tests use PGlite over the PostgreSQL wire protocol by default. Set `JAUNT_TEST_DATABASE` to test against an isolated native PostgreSQL database.

Playwright covers restores in both directions between Node.js and Chromium.

Run the S3 smoke test against an isolated private bucket with credentials available to the AWS SDK. The test removes its own objects. Set the origin to exercise the signed GET and PUT preflight.

```sh
JAUNT_TEST_S3_BUCKET=your-test-bucket JAUNT_S3_REGION=eu-north-1 \
  JAUNT_TEST_S3_ORIGIN=https://jaunt.example pnpm test:s3
```

For R2, set `JAUNT_S3_ENDPOINT`, use region `auto`, and supply the R2 keys via `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.

### Benchmarks

```sh
JAUNT_BENCH=1 JAUNT_BENCH_DISTRO=alpine pnpm exec vitest run test/cli.test.ts -t benchmarks
```

The benchmark uses 256, 512, and 1024 MiB guests and paces local object storage at 100 Mbit/s. It reports elapsed time, bytes, and object counts.

Set `JAUNT_BENCH_OUTPUT` to write JSON or `JAUNT_BENCH_DENSE=1` to add a guest with 32 MiB of incompressible tmpfs data.

Set `JAUNT_X64_NODE` to an x64 Node binary to test another architecture from arm64 Node.

For separate hosts, run `pnpm test:cross-host` on the source with `JAUNT_API` and `JAUNT_TOKEN`. Repeat on the target with the full link in `JAUNT_CROSS_HOST_LINK`. Keep that link private.
