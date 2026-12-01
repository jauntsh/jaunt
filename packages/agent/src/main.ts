import { connectAgent } from "./index.js";

async function enroll(api: string) {
  const metadata = "http://169.254.169.254/latest/";
  const token = await fetch(metadata + "api/token", {
    method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "60" }, signal: AbortSignal.timeout(3000),
  });
  if (!token.ok) throw new Error("Cannot obtain an IMDSv2 token");
  const headers = { "x-aws-ec2-metadata-token": await token.text() };
  const [document, signature] = await Promise.all(["document", "signature"].map(async (name) => {
    const response = await fetch(metadata + "dynamic/instance-identity/" + name, { headers, signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error("Cannot read instance identity");
    return response.text();
  }));
  const response = await fetch(new URL("/v1/hosts/enroll", api), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ document, signature }),
  });
  if (!response.ok) throw new Error("Host enrollment failed: " + response.status);
  const credential = await response.json() as { id: string; token: string };
  return { ...credential, region: (JSON.parse(document) as { region: string }).region };
}

const apiUrl = process.env.JAUNT_API;
if (!apiUrl) throw new Error("JAUNT_API is required");
const identity = process.env.JAUNT_HOST_ID && process.env.JAUNT_HOST_TOKEN
  ? { id: process.env.JAUNT_HOST_ID, token: process.env.JAUNT_HOST_TOKEN, region: process.env.JAUNT_REGION ?? "local" }
  : await enroll(apiUrl);
const agent = await connectAgent({
  apiUrl, ...identity, guestWisp: process.env.JAUNT_GUEST_WISP, assetOrigins: process.env.JAUNT_ASSET_ORIGINS?.split(","),
  runtimeDir: process.env.JAUNT_RUNTIME_DIR,
  maxRuntimeMs: process.env.JAUNT_MAX_RUNTIME_MS === undefined ? undefined : Number(process.env.JAUNT_MAX_RUNTIME_MS),
  maxEgressBytes: process.env.JAUNT_MAX_EGRESS_BYTES === undefined ? undefined : Number(process.env.JAUNT_MAX_EGRESS_BYTES),
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void agent.close(); });
await agent.done;
