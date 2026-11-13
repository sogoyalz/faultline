import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BotOptions } from "../../adapters/types.js";
import { setTimeout as sleep } from "node:timers/promises";
import { CarefulBot, NaiveBot, type BotAdapter } from "../../adapters/index.js";
import { ApiError, ExchangeTransportError } from "../../bots/shared/client.js";
import { MarketUnavailableError } from "../../bots/shared/base.js";
import { UncertainOrderError } from "../../bots/careful/index.js";
import { Exchange } from "../exchange/server.js";
import { check } from "../checkers/index.js";
import { scenarioSchema, type Scenario } from "../scenario.js";
import { html, type Result } from "../report/index.js";
import type { Entry } from "../history/index.js";
export type BotName = string;
async function createBot(
  name: BotName,
  options: BotOptions,
): Promise<BotAdapter> {
  if (name === "careful") return new CarefulBot(options);
  if (name === "naive") return new NaiveBot(options);
  const module: unknown = await import(pathToFileURL(resolve(name)).href);
  if (
    !module ||
    typeof module !== "object" ||
    !("createBot" in module) ||
    typeof module.createBot !== "function"
  )
    throw new Error("Adapter module must export createBot(options)");
  const adapter: unknown = await module.createBot(options);
  if (
    !adapter ||
    typeof adapter !== "object" ||
    !["start", "placeIntent", "position", "stop"].every(
      (method) =>
        method in adapter && typeof Reflect.get(adapter, method) === "function",
    )
  )
    throw new Error(
      "Adapter must implement start, placeIntent, position, and stop",
    );
  return adapter as BotAdapter;
}
export interface Run {
  result: Result;
  history: Entry[];
  scenario: Scenario;
}
export async function run(scenario: Scenario, botName: BotName): Promise<Run> {
  const exchange = new Exchange(scenario);
  const options = {
    timeoutMs: scenario.timeout_ms,
    staleMs: scenario.stale_ms,
    retryMs: 5,
    attempts: 3,
    now: () => exchange.time,
  };
  const bot = await createBot(botName, options);
  const errors: Result["intent_errors"] = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await bot.stop();
    } finally {
      await exchange.stop();
    }
  };
  try {
    await bot.start(await exchange.start());

    for (let i = 1; i <= scenario.workload.intents; i++) {
      const id = `i-${String(i).padStart(4, "0")}`;
      exchange.beginIntent(i, id);
      for (let tick = 0; tick < scenario.workload.ticks_per_intent; tick++) {
        exchange.tick();
        await sleep(1);
      }
      try {
        await bot.placeIntent({
          id,
          side: scenario.workload.side,
          amount: scenario.workload.amount,
        });
        exchange.history.add("intent_completed", { id });
      } catch (error) {
        if (!(
          error instanceof ApiError ||
          error instanceof ExchangeTransportError ||
          error instanceof MarketUnavailableError ||
          error instanceof UncertainOrderError
        ))
          throw error;
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ id, message });
        exchange.history.add("intent_error", { id, message });
      }
    }
    exchange.endFaults();
    // Wall time is used only for transport deadlines and the specified settlement window.
    await sleep(scenario.settle_ms);
    const final = {
      bot: await bot.position(),
      exchange: exchange.ledger.position(),
      stale_ms: scenario.stale_ms,
    };
    exchange.history.add("final_state", final);
    const verdicts = check(exchange.history.entries, final).filter((v) =>
      scenario.check.includes(v.rule),
    );
    const result: Result = {
      scenario: scenario.name,
      seed: scenario.seed,
      bot: botName,
      faults_fired: exchange.history.entries.filter((e) => e.event === "fault")
        .length,
      verdicts,
      reproduced: verdicts.some((v) => !v.pass) ? "1/1" : "0/1",
      intent_errors: errors,
    };
    // Stop transport before snapshotting, so late callbacks cannot mutate saved history.
    await close();
    return { result, history: [...exchange.history.entries], scenario };
  } finally {
    await close();
  }
}
export async function saveRun(output: string, run: Run): Promise<void> {
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  await writeFile(
    join(output, "scenario.json"),
    JSON.stringify(run.scenario, null, 2) + "\n",
  );
  await writeFile(
    join(output, "history.jsonl"),
    run.history.map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  // Fault decisions omit timestamps and history sequence numbers, which depend on transport timing.
  const faults = run.history
    .filter((e) => e.event === "fault")
    .map((e) => {
      const { request_seq: _seq, ...decision } = e.data;
      void _seq;
      return decision;
    });
  await writeFile(
    join(output, "faults.jsonl"),
    faults.map((f) => JSON.stringify(f)).join("\n") +
      (faults.length ? "\n" : ""),
  );
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(run.result, null, 2) + "\n",
  );
  await writeFile(join(output, "report.html"), html(run.result, run.history));
}
export async function loadRun(
  directory: string,
): Promise<{ scenario: Scenario; bot: BotName }> {
  const scenario = scenarioSchema.parse(
    JSON.parse(await readFile(join(directory, "scenario.json"), "utf8")),
  );
  const result: unknown = JSON.parse(
    await readFile(join(directory, "result.json"), "utf8"),
  );
  if (
    !result ||
    typeof result !== "object" ||
    !("bot" in result) ||
    typeof result.bot !== "string"
  )
    throw new Error("Saved run has no supported bot");
  return { scenario, bot: result.bot as BotName };
}
export async function repeated(
  scenario: Scenario,
  bot: BotName,
  count: number,
): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < count; i++) runs.push(await run(scenario, bot));
  const reproduced = `${runs.filter((r) => r.result.verdicts.some((v) => !v.pass)).length}/${count}`;
  for (const run of runs) run.result.reproduced = reproduced;
  return runs;
}
