import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const execute = promisify(execFile);
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function cli(args: string[]) {
  try {
    const result = await execute(process.execPath, [
      resolve("dist/src/cli.js"),
      ...args,
    ]);
    return { ...result, code: 0 };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return e;
  }
}
async function temp() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-cli-"));
  directories.push(directory);
  return directory;
}
it("runs, rechecks, replays, shrinks, and writes JUnit through the CLI", async () => {
  const directory = await temp();
  const scenario = join(directory, "scenario.yaml");
  await writeFile(
    scenario,
    "name: cli\nworkload:\n  intents: 2\nfaults:\n  - type: lost_ack\n    every: 1\n    limit: 1\nsettle_ms: 0\n",
  );
  const run = join(directory, "run");
  const xml = join(directory, "junit.xml");
  expect(
    (
      await cli([
        "run",
        scenario,
        "--bot",
        "naive",
        "--out",
        run,
        "--junit",
        xml,
      ])
    ).code,
  ).toBe(1);
  expect((await cli(["check", join(run, "history.jsonl")])).code).toBe(1);
  const replay = await cli(["replay", run, "--out", join(directory, "replay")]);
  expect(replay.code).toBe(1);
  expect(replay.stdout).toContain('"previous": false');
  expect(
    (
      await cli([
        "shrink",
        run,
        "--repeat",
        "1",
        "--out",
        join(directory, "shrink"),
      ])
    ).code,
  ).toBe(0);
  expect(await readFile(xml, "utf8")).toContain('failures="2"');
  expect(
    (
      await cli([
        "run",
        scenario,
        "--bot",
        "careful",
        "--out",
        join(directory, "careful"),
      ])
    ).code,
  ).toBe(0);
}, 15000);
it("returns usage errors without starting a run and exposes help and catalog", async () => {
  expect((await cli(["run", "does-not-exist.yaml"])).code).toBe(2);
  expect(
    (await cli(["run", "scenarios/healthy.yaml", "--repeat", "0"])).code,
  ).toBe(2);
  expect((await cli(["--help"])).code).toBe(0);
  expect((await cli(["list-faults"])).stdout).toContain("silent_disconnect");
});
it("loads an external adapter and returns exit 3 for unexpected failures", async () => {
  const directory = await temp();
  const adapter = join(directory, "broken.mjs");
  await writeFile(
    adapter,
    'export function createBot(){return {async start(){},async placeIntent(){throw new Error("Unexpected bot crash")},async position(){return {}},async stop(){}}}',
  );
  const result = await cli([
    "run",
    "scenarios/healthy.yaml",
    "--bot",
    adapter,
    "--out",
    join(directory, "crashed"),
  ]);
  expect(result.code).toBe(3);
  expect(result.stderr).toContain("Unexpected bot crash");
});

it("rejects an existing output directory before executing an adapter", async () => {
  const directory = await temp();
  const adapter = join(directory, "must-not-run.mjs");
  await writeFile(adapter, 'throw new Error("Adapter must not run");');
  const result = await cli([
    "run",
    "scenarios/healthy.yaml",
    "--bot",
    adapter,
    "--out",
    directory,
  ]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("Output already exists");
  expect(result.stderr).not.toContain("Adapter must not run");
});

it("refuses to execute adapter paths embedded in saved runs", async () => {
  const directory = await temp();
  const adapter = join(directory, "untrusted.mjs");
  await writeFile(adapter, 'throw new Error("Untrusted module executed");');
  await writeFile(
    join(directory, "scenario.json"),
    JSON.stringify({ name: "untrusted" }),
  );
  await writeFile(
    join(directory, "result.json"),
    JSON.stringify({ bot: adapter }),
  );
  for (const command of ["replay", "shrink"]) {
    const result = await cli([command, directory]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Select a trusted module explicitly");
    expect(result.stderr).not.toContain("Untrusted module executed");
  }
});

it("preserves existing JUnit files before starting a bot", async () => {
  const directory = await temp();
  const xml = join(directory, "junit.xml");
  const adapter = join(directory, "untrusted.mjs");
  await writeFile(xml, "existing evidence");
  await writeFile(adapter, 'throw new Error("Adapter must not run");');
  const result = await cli([
    "run",
    "scenarios/healthy.yaml",
    "--bot",
    adapter,
    "--out",
    join(directory, "run"),
    "--junit",
    xml,
  ]);
  expect(result.code).toBe(2);
  expect(result.stderr).not.toContain("Adapter must not run");
  expect(await readFile(xml, "utf8")).toBe("existing evidence");
});
