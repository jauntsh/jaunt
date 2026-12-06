import { UNKERNEL_VERSION } from "@jauntsh/shared";
import { CheckpointDisk, describeImage, fetchDistroImage } from "@jauntsh/sdk";
import type { Jaunt } from "@jauntsh/sdk";
import { nodeKernel } from "@jauntsh/sdk/node";
import { createKernel } from "unkernel/node";
import type { HttpBaseRef } from "@jauntsh/shared";
import { guestBackend } from "./config.js";
import type { Settings } from "./config.js";

const release = "https://github.com/pithings/unkernel/releases/download/v" + UNKERNEL_VERSION + "/";

export async function boot(jaunt: Jaunt, options: { name: string; distro: string; mem: number; network?: boolean; config?: Settings }) {
  if (!["alpine", "debian", "base"].includes(options.distro)) throw new Error("Select alpine, debian, or base");
  if (!Number.isInteger(options.mem) || options.mem < 48 || options.mem > 2048) throw new Error("--mem must be between 48 and 2048 MiB");
  const kernel = await nodeKernel();
  const disk = await CheckpointDisk.open({ kernel });
  let distro: HttpBaseRef | undefined;
  let distroDisk;
  if (options.distro !== "base") {
    const root = new URL(process.env.JAUNT_DISTRO_URL ?? release);
    distro = await describeImage(new URL(options.distro + ".erofs", root).href);
    distroDisk = await fetchDistroImage(distro);
  }
  const vm = await createKernel({
    kernel, ...(distroDisk ? { distro: distroDisk } : {}),
    memoryMiB: options.mem, disks: [disk.device], cpus: 1,
    ...(options.network ? { net: guestBackend(options.config?.network) } : {}),
  });
  try {
    const machine = await jaunt.attach(vm, { name: options.name, disks: [disk], distro });
    return machine;
  } catch (error) {
    vm.stop();
    throw error;
  }
}
