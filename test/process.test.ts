import { expect, it } from "vitest";
import { once } from "node:events";
import { ManagedProcess } from "../adapters/process.js";

it("marks a failed spawn dead immediately instead of waiting for startup timeout", async () => {
  const process = new ManagedProcess(
    "/nonexistent/faultline-executable",
    [],
    ".",
  );
  await once(process.child, "error");
  expect(process.alive()).toBe(false);
  expect(process.output).toContain("ENOENT");
  await process.stop();
});
