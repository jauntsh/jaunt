import { expect, test } from "@playwright/test";
import { CheckpointDisk, Jaunt } from "@jauntsh/sdk";
import type { Machine } from "@jauntsh/sdk";
import { nodeCodec, nodeKernel } from "@jauntsh/sdk/node";
import { createKernel } from "unkernel/node";
import { fixture } from "../fixture.js";

test("the hosted page resumes a checkpoint and saves browser changes for the owner", async ({ page }) => {
  const env = await fixture({ web: true });
  let source: Machine | undefined;
  let returned: Machine | undefined;
  try {
    const kernel = await nodeKernel();
    const jaunt = new Jaunt({ apiUrl: env.apiUrl, token: env.token, codec: nodeCodec, createKernel, kernel });
    const disk = await CheckpointDisk.open({ kernel });
    const vm = await createKernel({ kernel, disks: [disk.device], memoryMiB: 64 });
    try { source = await jaunt.attach(vm, { name: "hosted resume", disks: [disk] }); }
    catch (error) { await vm.stop(); throw error; }
    const shell = await vm.spawn("sh", ["-c", [
      "ram=browser-memory", "echo browser-disk >/data/location", "sync", "echo READY",
      'read answer; echo "$ram $(cat /data/location) $answer"', "exec sh -i",
    ].join("\n")], { detachable: true });
    const reader = shell.output.getReader();
    const decoder = new TextDecoder();
    try {
      let output = "";
      while (!output.includes("READY")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Source shell exited");
        output += decoder.decode(value, { stream: true });
      }
    } finally { reader.releaseLock(); }
    const { link } = await source.save({ stop: true });
    await page.goto(link);
    await page.getByLabel("Jaunt owner token").fill(env.token);
    const [sessionRequest] = await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).pathname.endsWith("/browser-session")),
      page.getByRole("button", { name: "Sign in and resume" }).click(),
    ]);
    expect(sessionRequest.headers()["content-type"]).toBe("application/json");
    expect(sessionRequest.postDataJSON()).toEqual({});
    await expect(page.getByRole("status")).toHaveText("Machine running in this browser.", { timeout: 45_000 });
    const enter = async (command: string) => {
      await page.locator(".xterm-helper-textarea").focus();
      await page.keyboard.type(command);
      await page.keyboard.press("Enter");
    };
    await enter("browser-reply");
    await expect(page.locator(".xterm-rows")).toContainText("browser-memory browser-disk browser-reply");
    await enter("echo browser-saved >/data/second; sync; echo DISK-WRITTEN");
    await expect(page.locator(".xterm-rows")).toContainText("DISK-WRITTEN");
    await page.getByRole("button", { name: "Save and stop" }).click();
    await expect(page.getByRole("status")).toContainText("Checkpoint 2 saved", { timeout: 45_000 });
    const portable = await source.browserLink();
    const nextPage = await page.context().newPage();
    try {
      await nextPage.goto(portable.link);
      await expect(nextPage.getByRole("status")).toHaveText("Machine running in this browser.", { timeout: 45_000 });
      await expect(nextPage.getByLabel("Jaunt owner token")).toBeHidden();
      await nextPage.getByRole("button", { name: "Save and stop" }).click();
      await expect(nextPage.getByRole("status")).toContainText("Checkpoint 3 saved", { timeout: 45_000 });
    } finally { await nextPage.close(); }
    returned = await jaunt.resumeMachine(link);
    expect((await returned.kernel!.exec("cat", ["/data/second"])).stdout.trim()).toBe("browser-saved");
  } finally { await returned?.stop(); await source?.stop(); await env.close(); }
});
