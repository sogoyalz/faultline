#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import { mkdir, readFile, writeFile, lstat } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { loadScenario, scenarioSchema } from "./scenario.js";
import { repeated, saveRun, loadRun, type BotName } from "./runner/index.js";
import { check } from "./checkers/index.js";
import { readHistory } from "./history/index.js";
import { junit } from "./report/index.js";
import { shrink } from "./shrink/index.js";
import { Exchange } from "./exchange/server.js";
const integer = (value: string): number => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new InvalidArgumentError("Expected nonnegative integer");
  return n;
};
const repeats = (value: string): number => {
  const n = integer(value);
  if (n < 1 || n > 1000)
    throw new InvalidArgumentError("Repeat must be 1 through 1000");
  return n;
};
const bot = (value: string): BotName => {
  if (value === "naive" || value === "careful") return value;
  if (!/\.(mjs|js)$/.test(value))
    throw new InvalidArgumentError(
      "Use naive, careful, or a .js/.mjs adapter module",
    );
  return resolve(value);
};
async function requireNewOutput(directory: string): Promise<void> {
  try {
    await lstat(directory);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return;
    throw error;
  }
  throw new InvalidArgumentError(
    `Output already exists: ${directory}. Choose a new --out directory.`,
  );
}
const output = () => join("runs", `${Date.now()}-${randomUUID().slice(0, 8)}`);
const program = new Command()
  .name("faultline")
  .description("Correctness testing for trading bots")
  .version(
    JSON.parse(
      await readFile(new URL("../../package.json", import.meta.url), "utf8"),
    ).version,
  )
  .exitOverride();
program
  .command("run")
  .argument("<scenario>")
  .option("--bot <name>", "Sample bot or adapter module", bot, "careful")
  .option("--seed <n>", "Override seed", integer)
  .option("--repeat <n>", "Reproduction runs", repeats, 1)
  .option("--out <directory>", "New output directory")
  .option("--junit <file>", "JUnit output")
  .action(
    async (
      path: string,
      options: {
        bot: BotName;
        seed?: number;
        repeat: number;
        out?: string;
        junit?: string;
      },
    ) => {
      const scenario = await loadScenario(path);
      if (options.seed !== undefined) scenario.seed = options.seed;
      scenarioSchema.parse(scenario);
      const directory = options.out ?? output();
      await requireNewOutput(directory);
      if (options.junit) await requireNewOutput(options.junit);
      const runs = await repeated(scenario, options.bot, options.repeat);
      for (const [i, run] of runs.entries()) {
        const destination =
          runs.length === 1 ? directory : join(directory, `run-${i + 1}`);
        await saveRun(destination, run);
        console.log(
          `${destination}: ${run.result.verdicts.map((v) => `${v.rule}=${v.pass ? "PASS" : "FAIL"}${v.certainty === "suspected" ? "(suspected)" : ""}`).join(" ")}\nReport: ${join(destination, "report.html")}\nRejected or unresolved intents: ${run.result.intent_errors.length}`,
        );
      }
      if (options.junit) {
        await mkdir(dirname(options.junit), { recursive: true });
        await writeFile(options.junit, junit(runs.map((r) => r.result)), {
          flag: "wx",
        });
      }
      process.exitCode = runs.some((r) =>
        r.result.verdicts.some((v) => !v.pass),
      )
        ? 1
        : 0;
    },
  );
program
  .command("check")
  .argument("<history>")
  .action(async (path: string) => {
    const verdicts = check(await readHistory(path));
    console.log(JSON.stringify(verdicts, null, 2));
    process.exitCode = verdicts.some((v) => !v.pass) ? 1 : 0;
  });
program
  .command("replay")
  .argument("<run-directory>")
  .option("--bot <name>", "Explicitly select a trusted adapter", bot)
  .option("--out <directory>")
  .action(
    async (directory: string, options: { out?: string; bot?: BotName }) => {
      const destination = options.out ?? output();
      await requireNewOutput(destination);
      const saved = await loadRun(directory, options.bot);
      const [run] = await repeated(saved.scenario, saved.bot, 1);
      if (!run) throw new Error("No replay");
      const old = JSON.parse(
        await readFile(join(directory, "result.json"), "utf8"),
      ) as { verdicts: { rule: string; pass: boolean }[] };
      const comparison = run.result.verdicts.map((v) => ({
        rule: v.rule,
        previous: old.verdicts.find((p) => p.rule === v.rule)?.pass,
        current: v.pass,
      }));
      await saveRun(destination, run);
      console.log(JSON.stringify({ output: destination, comparison }, null, 2));
      process.exitCode = run.result.verdicts.some((v) => !v.pass) ? 1 : 0;
    },
  );
program
  .command("shrink")
  .argument("<run-directory>")
  .option("--bot <name>", "Explicitly select a trusted adapter", bot)
  .option("--repeat <n>", "Reruns per candidate", repeats, 3)
  .option("--out <directory>")
  .action(
    async (
      directory: string,
      options: { repeat: number; out?: string; bot?: BotName },
    ) => {
      const destination = options.out ?? output();
      await requireNewOutput(destination);
      const saved = await loadRun(directory, options.bot);
      const reduced = await shrink(saved.scenario, saved.bot, options.repeat);
      for (const [i, run] of reduced.runs.entries())
        await saveRun(join(destination, `run-${i + 1}`), run);
      await writeFile(
        join(destination, "minimal-scenario.json"),
        JSON.stringify(reduced.scenario, null, 2) + "\n",
      );
      console.log(
        `${saved.scenario.faults.length} -> ${reduced.scenario.faults.length} faults; ${reduced.target}; saved ${destination}`,
      );
    },
  );
program
  .command("serve")
  .argument("<scenario>")
  .option("--port <n>", "Listening port", integer, 8080)
  .option("--host <address>", "Bind address", "127.0.0.1")
  .action(async (path: string, options: { port: number; host: string }) => {
    if (options.port > 65535)
      throw new InvalidArgumentError("Port out of range");
    const exchange = new Exchange(await loadScenario(path));
    console.log(
      JSON.stringify(await exchange.start(options.port, options.host), null, 2),
    );
    const timer = setInterval(() => exchange.tick(), exchange.scenario.tick_ms);
    const stop = async () => {
      clearInterval(timer);
      await exchange.stop();
    };
    process.once("SIGINT", () => {
      void stop();
    });
    process.once("SIGTERM", () => {
      void stop();
    });
  });
program
  .command("list-faults")
  .action(() =>
    console.log(
      "Order requests: lost_ack, late_ack, error_after_accept, rate_limit\n  on: order_new; every: 5; limit: 4; probability: 1; delay_ms: 200 (late_ack)\nStreams: frozen_prices, silent_disconnect, dropped_order_events\n  after_intent: N; for_ticks: 150 (freeze and dropped events)\nSchedules use counts. Stream intent schedules require the runner.",
    ),
  );
try {
  await program.parseAsync();
} catch (error) {
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  if (code === "commander.helpDisplayed" || code === "commander.version")
    process.exitCode = 0;
  else {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode =
      code.startsWith("commander.") ||
      code === "ENOENT" ||
      (error instanceof Error &&
        ["ZodError", "YAMLParseError"].includes(error.name))
        ? 2
        : 3;
  }
}
