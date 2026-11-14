/**
 * Runs an unmodified Freqtrade process against the Faultline exchange.
 *
 * Freqtrade decides when to trade; Faultline only supplies the market and the
 * faults, so this is an autonomous adapter. The position Faultline checks is the
 * holdings implied by Freqtrade's own order records: starting balances plus every
 * executed amount Freqtrade believes it bought or sold.
 *
 * Environment:
 *   FAULTLINE_FREQTRADE       Freqtrade executable (default: "freqtrade" on PATH).
 *   FAULTLINE_FREQTRADE_KEEP  Keep the working directory (config, database, log)
 *                             and print its path, for inspection after a run.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { BotAdapter, BotEnvironment } from "../../adapters/types.js";
import { GeminiClient } from "../../bots/shared/client.js";
import { decimal, units } from "../../bots/shared/money.js";
import { ManagedProcess, freePort, sleep } from "../process.js";

const STARTUP_MS = 120_000;
const QUIESCE_MS = 30_000;
const API_USER = "faultline";
const API_PASSWORD = "faultline-local-only";
// Strategies are Python sources, so they stay beside the TypeScript source.
const strategies = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../adapters/freqtrade/strategies",
);

const orderSchema = z.object({
  ft_order_side: z.enum(["buy", "sell"]),
  filled: z.number().nullable(),
  safe_price: z.number().nullable(),
  average: z.number().nullable().optional(),
  is_open: z.boolean(),
});
const tradeSchema = z.object({
  trade_id: z.number(),
  has_open_orders: z.boolean().optional(),
  orders: z.array(orderSchema),
});
/** `/status` lists open trades; `/trades` lists closed trades only. */
const openSchema = z.array(tradeSchema);
const closedSchema = z.object({ trades: z.array(tradeSchema) });

/** Float from Freqtrade's API to fixed eight-decimal units. */
const fixed = (value: number): bigint => units(value.toFixed(8));

export class FreqtradeAdapter implements BotAdapter {
  private process?: ManagedProcess;
  private directory?: string;
  private api = "";
  private initial: Record<"btc" | "usd", bigint> = { btc: 0n, usd: 0n };
  async start(env: BotEnvironment): Promise<void> {
    if (this.process) throw new Error("Freqtrade adapter already started");
    if (
      env.symbols &&
      (env.symbols.length !== 1 || env.symbols[0] !== "btcusd")
    )
      throw new Error(
        "The bundled freqtrade probe supports only BTC/USD; use a BTC/USD scenario or a custom adapter",
      );
    // Starting balances, read before Freqtrade runs.
    const balances = z
      .array(z.object({ currency: z.string(), amount: z.string() }))
      .parse(await new GeminiClient(env, 5000).post("/v1/balances"));
    for (const asset of ["btc", "usd"] as const)
      this.initial[asset] = units(
        balances.find((b) => b.currency.toLowerCase() === asset)?.amount ?? "0",
      );
    this.directory = await mkdtemp(join(tmpdir(), "faultline-freqtrade-"));
    const port = await freePort();
    this.api = `http://127.0.0.1:${port}/api/v1`;
    const urls = {
      urls: {
        api: {
          public: env.restUrl,
          private: env.restUrl,
          web: env.restUrl,
          webExchange: env.restUrl,
        },
      },
    };
    const config = {
      max_open_trades: 1,
      stake_currency: "USD",
      stake_amount: 60,
      tradable_balance_ratio: 0.99,
      dry_run: false,
      cancel_open_orders_on_exit: false,
      trading_mode: "spot",
      unfilledtimeout: { entry: 30, exit: 30, unit: "seconds" },
      entry_pricing: {
        price_side: "same",
        use_order_book: false,
        price_last_balance: 0,
      },
      exit_pricing: { price_side: "same", use_order_book: false },
      // Gemini accepts limit orders only.
      order_types: {
        entry: "limit",
        exit: "limit",
        emergency_exit: "limit",
        force_entry: "limit",
        force_exit: "limit",
        stoploss: "limit",
        stoploss_on_exchange: false,
      },
      exchange: {
        name: "gemini",
        key: env.apiKey,
        secret: env.apiSecret,
        ccxt_config: urls,
        ccxt_async_config: urls,
        pair_whitelist: ["BTC/USD"],
      },
      pairlists: [{ method: "StaticPairList" }],
      api_server: {
        enabled: true,
        listen_ip_address: "127.0.0.1",
        listen_port: port,
        username: API_USER,
        password: API_PASSWORD,
        jwt_secret_key: "faultline-local-only-jwt-secret-key",
        ws_token: "faultline-local-only",
      },
      bot_name: "faultline",
      initial_state: "running",
      internals: { process_throttle_secs: 1, heartbeat_interval: 0 },
      strategy: process.env.FAULTLINE_FREQTRADE_STRATEGY ?? "FaultlineProbe",
      strategy_path: strategies,
      user_data_dir: this.directory,
      db_url: `sqlite:///${join(this.directory, "trades.sqlite")}`,
    };
    const configPath = join(this.directory, "config.json");
    await writeFile(configPath, JSON.stringify(config, null, 2));
    this.process = new ManagedProcess(
      process.env.FAULTLINE_FREQTRADE ?? "freqtrade",
      [
        "trade",
        "--config",
        configPath,
        "--logfile",
        join(this.directory, "freqtrade.log"),
      ],
      this.directory,
    );
    await this.waitForFirstLoop();
  }
  private async request(path: string, method = "GET"): Promise<unknown> {
    const response = await fetch(this.api + path, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${API_USER}:${API_PASSWORD}`).toString("base64")}`,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
      throw new Error(`Freqtrade API ${path} returned ${response.status}`);
    return response.json();
  }
  /** Waits until Freqtrade has completed one full processing loop. */
  private async waitForFirstLoop(): Promise<void> {
    const deadline = Date.now() + STARTUP_MS;
    while (Date.now() < deadline) {
      if (!this.process?.alive())
        throw new Error(
          `Freqtrade exited during startup:\n${this.process?.output}`,
        );
      try {
        const health = z
          .object({ last_process: z.string().nullable().optional() })
          .parse(await this.request("/health"));
        if (health.last_process) return;
      } catch {
        // API not up yet.
      }
      await sleep(250);
    }
    throw new Error(
      `Freqtrade did not start in time:\n${this.process?.output}`,
    );
  }
  async quiesce(): Promise<void> {
    await this.request("/stopentry", "POST");
    const deadline = Date.now() + QUIESCE_MS;
    while (Date.now() < deadline) {
      const open = openSchema.parse(await this.request("/status"));
      if (!open.some((t) => t.has_open_orders)) return;
      await sleep(500);
    }
    // Orders the bot cannot resolve are a finding, not an adapter failure:
    // the settlement window and position check record what happens next.
  }
  /** Holdings implied by Freqtrade's own records of executed orders. */
  async position(): Promise<Record<string, string>> {
    const open = openSchema.parse(await this.request("/status"));
    const { trades: closed } = closedSchema.parse(
      await this.request("/trades?limit=500"),
    );
    if (closed.length >= 500)
      throw new Error(
        "Freqtrade trade history reached the 500-record limit; position cannot be verified completely",
      );
    // A trade can close between the two API calls. Count its latest record once.
    const trades = [
      ...new Map(
        [...open, ...closed].map((trade) => [trade.trade_id, trade]),
      ).values(),
    ];
    let btc = this.initial.btc;
    let usd = this.initial.usd;
    for (const trade of trades)
      for (const order of trade.orders) {
        if (!order.filled) continue;
        const amount = fixed(order.filled);
        const price = fixed(order.average ?? order.safe_price ?? 0);
        const quote = (amount * price) / 100000000n;
        if (order.ft_order_side === "buy") {
          btc += amount;
          usd -= quote;
        } else {
          btc -= amount;
          usd += quote;
        }
      }
    return { btc: decimal(btc), usd: decimal(usd) };
  }
  async stop(): Promise<void> {
    await this.process?.stop();
    if (!this.directory) return;
    if (process.env.FAULTLINE_FREQTRADE_KEEP)
      console.error(`Freqtrade working directory: ${this.directory}`);
    else await rm(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
export function createBot(): BotAdapter {
  return new FreqtradeAdapter();
}
