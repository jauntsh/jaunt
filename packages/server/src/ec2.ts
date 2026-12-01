import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { DescribeInstancesCommand, EC2Client, RunInstancesCommand, TerminateInstancesCommand } from "@aws-sdk/client-ec2";
import { z } from "zod";
import { HttpError } from "./db.js";
import type { HostProvider } from "./hosts.js";

type Region = { launchTemplate: string; identityCertificate: string };
const instanceId = z.string().regex(/^i-[a-f0-9]+$/);
const identitySchema = z.object({ instanceId, region: z.string(), accountId: z.string() });

export function ec2Hosts(accountId: string, regions: Record<string, Region>): HostProvider {
  const clients = new Map(Object.entries(regions).map(([region, config]) => [
    region, { config, client: new EC2Client({ region }), certificate: createPublicKey(config.identityCertificate) },
  ]));
  const reserved = new Map<string, { region: string; owner: string }>();
  const enrolled = new Set<string>();

  async function provision(owner: string, region?: string) {
    const selected = region ?? clients.keys().next().value;
    const entry = selected && clients.get(selected);
    if (!selected || !entry) throw new HttpError(503, "No EC2 launch template configured for this region");
    const result = await entry.client.send(new RunInstancesCommand({
      MinCount: 1, MaxCount: 1, ClientToken: randomUUID(),
      LaunchTemplate: { LaunchTemplateId: entry.config.launchTemplate, Version: "$Default" },
      TagSpecifications: [{ ResourceType: "instance", Tags: [
        { Key: "JauntManaged", Value: "true" }, { Key: "JauntOwner", Value: owner },
      ] }],
      MetadataOptions: { HttpEndpoint: "enabled", HttpTokens: "required", HttpPutResponseHopLimit: 1 },
    }));
    const id = instanceId.parse(result.Instances?.[0]?.InstanceId);
    reserved.set(id, { region: selected, owner });
    return id;
  }

  async function enroll({ document, signature }: { document: string; signature: string }) {
    let identity: z.infer<typeof identitySchema>;
    try { identity = identitySchema.parse(JSON.parse(document)); }
    catch { throw new HttpError(403, "Invalid instance identity"); }
    const entry = clients.get(identity.region);
    const expected = reserved.get(identity.instanceId);
    if (!entry || !expected || expected.region !== identity.region || identity.accountId !== accountId
      || enrolled.has(identity.instanceId)
      || !verify("sha256", Buffer.from(document), entry.certificate, Buffer.from(signature, "base64"))) {
      throw new HttpError(403, "Invalid or unassigned instance identity");
    }
    enrolled.add(identity.instanceId);
    try {
      const state = await entry.client.send(new DescribeInstancesCommand({ InstanceIds: [identity.instanceId] }));
      const instance = state.Reservations?.[0]?.Instances?.[0];
      const owner = instance?.Tags?.find(({ Key }) => Key === "JauntOwner")?.Value;
      if (instance?.State?.Name !== "running" || owner !== expected.owner) throw new HttpError(403, "Instance is not assigned");
      return { id: identity.instanceId, owner, token: randomBytes(32).toString("base64url") };
    } catch (error) {
      enrolled.delete(identity.instanceId);
      throw error;
    }
  }

  async function terminate(id: string) {
    const record = reserved.get(id);
    if (!record) return;
    await clients.get(record.region)!.client.send(new TerminateInstancesCommand({ InstanceIds: [id] }));
    reserved.delete(id);
    enrolled.delete(id);
  }

  return { provision, enroll, terminate };
}
