/**
 * Runs Hummingbot's Gemini connector against the Faultline exchange through
 * `driver.py`. See adapters/hummingbot/README.md.
 *
 * Hummingbot decides when to trade, so this is an autonomous adapter. The
 * position Faultline checks is the starting balance plus every fill Hummingbot
 * reported as an OrderFilled event.
 *
 * Environment:
 *   FAULTLINE_HUMMINGBOT_PYTHON  Python with Hummingbot installed (default: python3).
 *   FAULTLINE_HUMMINGBOT_KEEP    Keep the working directory (driver log) and print it.
 *   FAULTLINE_HUMMINGBOT_DELAY   Seconds to wait after readiness before the first
 *                                order, so it lands inside a stream fault window.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWriteStream } from "node:fs";
import { z } from "zod";
import type { BotAdapter, BotEnvironment } from "../../adapters/types.js";
import { GeminiClient } from "../../bots/shared/client.js";
import { decimal, units } from "../../bots/shared/money.js";
import { ManagedProcess, freePort, sleep } from "../process.js";

const STARTUP_MS = 120_000;
const QUIESCE_MS = 30_000;
// Python sources stay beside the TypeScript source.
const driver = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../adapters/hummingbot/driver.py",
);
const stateSchema = z.object({
  fills: z.array(
    z.object({
      side: z.enum(["buy", "sell"]),
      amount: z.string(),
      price: z.string(),
    }),
  ),
  in_flight: z.number(),
});

export class HummingbotAdapter implements BotAdapter {
  private process?: ManagedProcess;
  private directory?: string;
  private api = "";
  private initial: Record<"btc" | "usd", bigint> = { btc: 0n, usd: 0n };
  async start(env: BotEnvironment): Promise<void> {
    if (this.process) throw new Error("Hummingbot adapter already started");
    if (
      env.symbols &&
      (env.symbols.length !== 1 || env.symbols[0] !== "btcusd")
    )
      throw new Error(
        "The bundled hummingbot probe supports only BTC/USD; use a BTC/USD scenario or a custom adapter",
      );
    const balances = z
      .array(z.object({ currency: z.string(), amount: z.string() }))
      .parse(await new GeminiClient(env, 5000).post("/v1/balances"));
    for (const asset of ["btc", "usd"] as const)
      this.initial[asset] = units(
        balances.find((b) => b.currency.toLowerCase() === asset)?.amount ?? "0",
      );
    this.directory = await mkdtemp(join(tmpdir(), "faultline-hummingbot-"));
    const port = await freePort();
    this.api = `http://127.0.0.1:${port}`;
    this.process = new ManagedProcess(
      process.env.FAULTLINE_HUMMINGBOT_PYTHON ?? "python3",
      [
        driver,
        "--rest",
        env.restUrl,
        "--ws",
        env.restUrl.replace(/^http/, "ws"),
        "--key",
        env.apiKey,
        "--secret",
        env.apiSecret,
        "--port",
        String(port),
        "--first-order-delay",
        process.env.FAULTLINE_HUMMINGBOT_DELAY ?? "0",
      ],
      this.directory,
    );
    const log = createWriteStream(join(this.directory, "hummingbot.log"));
    this.process.child.stdout?.pipe(log);
    this.process.child.stderr?.pipe(log);
    const deadline = Date.now() + STARTUP_MS;
    while (Date.now() < deadline) {
      if (!this.process.alive())
        throw new Error(
          `Hummingbot exited during startup:\n${this.process.output}`,
        );
      try {
        const health = z
          .object({ ready: z.boolean() })
          .parse(await this.request("/health"));
        if (health.ready) return;
      } catch {
        // Control API not up yet.
      }
      await sleep(250);
    }
    throw new Error(
      `Hummingbot did not start in time:\n${this.process.output}`,
    );
  }
  private async request(path: string, method = "GET"): Promise<unknown> {
    const response = await fetch(this.api + path, {
      method,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
      throw new Error(`Hummingbot driver ${path} returned ${response.status}`);
    return response.json();
  }
  async quiesce(): Promise<void> {
    await this.request("/stop", "POST");
    const deadline = Date.now() + QUIESCE_MS;
    while (Date.now() < deadline) {
      const state = stateSchema.parse(await this.request("/state"));
      if (state.in_flight === 0) return;
      await sleep(500);
    }
    // Orders the bot cannot resolve are a finding, not an adapter failure:
    // the settlement window and position check record what happens next.
  }
  /** Holdings implied by the fills Hummingbot reported. */
  async position(): Promise<Record<string, string>> {
    const { fills } = stateSchema.parse(await this.request("/state"));
    let btc = this.initial.btc;
    let usd = this.initial.usd;
    for (const fill of fills) {
      const amount = units(Number(fill.amount).toFixed(8));
      const quote =
        (amount * units(Number(fill.price).toFixed(8))) / 100000000n;
      btc += fill.side === "buy" ? amount : -amount;
      usd += fill.side === "buy" ? -quote : quote;
    }
    return { btc: decimal(btc), usd: decimal(usd) };
  }
  async stop(): Promise<void> {
    await this.process?.stop();
    if (!this.directory) return;
    if (process.env.FAULTLINE_HUMMINGBOT_KEEP)
      console.error(`Hummingbot working directory: ${this.directory}`);
    else await rm(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
export function createBot(): BotAdapter {
  return new HummingbotAdapter();
}
