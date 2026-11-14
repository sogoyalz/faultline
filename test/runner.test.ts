import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { run, saveRun } from "../src/runner/index.js";
import { scenarioSchema } from "../src/scenario.js";
import { readHistory } from "../src/history/index.js";
import { check } from "../src/checkers/index.js";
import { shrink } from "../src/shrink/index.js";
const directories: string[] = [];
afterEach(async () => {
  for (const d of directories.splice(0))
    await rm(d, { recursive: true, force: true });
});
const scenario = (faults: unknown[] = []) =>
  scenarioSchema.parse({
    name: "integration",
    workload: { intents: 3 },
    faults,
    settle_ms: 0,
    timeout_ms: 40,
  });
it("both bots pass a healthy end-to-end run", async () => {
  for (const bot of ["naive", "careful"] as const)
    expect(
      (await run(scenario(), bot)).result.verdicts.every((v) => v.pass),
    ).toBe(true);
});
it.each(["lost_ack", "late_ack", "error_after_accept"] as const)(
  "detects naive duplication and position drift under %s",
  async (type) => {
    const s = scenario([{ type, every: 1, limit: 1, delay_ms: 80 }]);
    const naive = await run(s, "naive");
    expect(naive.result.verdicts.map((v) => v.pass)).toEqual([
      false,
      false,
      true,
    ]);
    expect((await run(s, "careful")).result.verdicts.every((v) => v.pass)).toBe(
      true,
    );
  },
);
it.each(["frozen_prices", "silent_disconnect"] as const)(
  "detects naive stale trading under %s",
  async (type) => {
    const s = scenarioSchema.parse({
      name: "stale",
      workload: { intents: 3, ticks_per_intent: 3 },
      faults: [{ type, after_intent: 1, for_ticks: 100 }],
      stale_ms: 100,
      tick_ms: 100,
      settle_ms: 0,
    });
    expect(
      (await run(s, "naive")).result.verdicts.find(
        (v) => v.rule === "stale_prices",
      )?.pass,
    ).toBe(false);
    const careful = await run(s, "careful");
    expect(careful.result.verdicts.every((v) => v.pass)).toBe(true);
    expect(careful.result.intent_errors.length).toBeGreaterThan(0);
  },
);
it("rate limits reject without filling and preserve careful safety", async () => {
  const result = await run(
    scenario([{ type: "rate_limit", every: 1, limit: 1 }]),
    "careful",
  );
  expect(result.result.verdicts.every((v) => v.pass)).toBe(true);
  expect(result.result.intent_errors).toHaveLength(1);
});
it("saves self-contained history, reports and reproducible fault decisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "faultline-"));
  directories.push(root);
  const s = scenario([{ type: "lost_ack", every: 2, limit: 1 }]);
  const first = await run(s, "naive");
  await saveRun(join(root, "a"), first);
  const second = await run(s, "naive");
  await saveRun(join(root, "b"), second);
  expect(await readFile(join(root, "a", "faults.jsonl"), "utf8")).toBe(
    await readFile(join(root, "b", "faults.jsonl"), "utf8"),
  );
  expect(check(await readHistory(join(root, "a", "history.jsonl")))).toEqual(
    first.result.verdicts,
  );
  expect(await readFile(join(root, "a", "report.html"), "utf8")).toContain(
    "FAIL",
  );
  await expect(saveRun(join(root, "a"), first)).rejects.toThrow();
});
it("shrinks an actual failure while preserving the failed rule", async () => {
  const s = scenario([
    { type: "rate_limit", every: 100, limit: 1 },
    { type: "lost_ack", every: 1, limit: 1 },
  ]);
  const reduced = await shrink(s, "naive", 3);
  expect(reduced.scenario.faults).toHaveLength(1);
  expect(reduced.scenario.faults[0]?.type).toBe("lost_ack");
  expect(reduced.target).toBe("at_most_once");
});
it("careful bot passes 200 seeded schedules", async () => {
  for (let seed = 0; seed < 200; seed++) {
    const s = scenario([
      { type: "lost_ack", every: 1, limit: 1, probability: 0.5 },
      { type: "error_after_accept", every: 1, limit: 1, probability: 0.5 },
    ]);
    s.seed = seed;
    const result = await run(s, "careful");
    expect(
      result.result.verdicts.every((v) => v.pass),
      `seed ${seed}`,
    ).toBe(true);
  }
}, 30000);

it("runs a fresh autonomous control, persists it, and labels excess executions as suspected", async () => {
  const s = scenario([{ type: "lost_ack", every: 1, limit: 1 }]);
  s.tick_ms = 5;
  const result = await run(s, "test/fixtures/autonomous.mjs");
  expect(result.control).toBeDefined();
  expect(result.control!.scenario.faults).toEqual([]);
  const verdict = result.result.verdicts.find((v) => v.rule === "at_most_once");
  expect(verdict).toMatchObject({ pass: false, certainty: "suspected" });
  expect(verdict!.note).toContain("2 executed orders versus 1");
  expect(
    result.history
      .filter((e) => e.event === "fill")
      .every((e) => e.data.intent_id === undefined),
  ).toBe(true);
  const root = await mkdtemp(join(tmpdir(), "faultline-control-"));
  directories.push(root);
  await saveRun(join(root, "run"), result);
  expect(check(await readHistory(join(root, "run", "history.jsonl")))).toEqual(
    result.result.verdicts,
  );
  expect(
    await readFile(join(root, "run", "control", "result.json"), "utf8"),
  ).toContain('"faults_fired": 0');
});
