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
import { units } from "../../bots/shared/money.js";
import { ManagedProcess, freePort, sleep } from "../process.js";

import {
  adapterMarkets,
  applyFill,
  initialBalances,
  positionStrings,
} from "../markets.js";
import type { MarketSpec } from "../../src/exchange/markets.js";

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
  filled: z.number().nonnegative().nullable(),
  cost: z.number().nonnegative().optional(),
  safe_price: z.number().nullable(),
  average: z.number().nullable().optional(),
  is_open: z.boolean(),
});
const tradeSchema = z.object({
  trade_id: z.number(),
  pair: z.string(),
  has_open_orders: z.boolean().optional(),
  orders: z.array(orderSchema),
});
/** `/status` lists open trades; `/trades` lists closed trades only. */
const openSchema = z.array(tradeSchema);
const closedSchema = z.object({
  trades: z.array(tradeSchema),
  total_trades: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
});

/** Float from Freqtrade's API to fixed eight-decimal units. */
const fixed = (value: number): bigint => units(value.toFixed(8));

export class FreqtradeWorker {
  private process?: ManagedProcess;
  private directory?: string;
  private api = "";
  constructor(private markets: MarketSpec[]) {}
  async start(env: BotEnvironment): Promise<void> {
    if (this.process) throw new Error("Freqtrade adapter already started");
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
      max_open_trades: this.markets.length,
      stake_currency: this.markets[0]!.quote.toUpperCase(),
      stake_amount: this.markets[0]!.quote === "btc" ? 0.001 : 60,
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
        pair_whitelist: this.markets.map((m) =>
          `${m.base}/${m.quote}`.toUpperCase(),
        ),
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
  async position(): Promise<Record<string, bigint>> {
    if (this.process && !this.process.alive())
      throw new Error(`Freqtrade exited: ${this.process.output}`);
    const open = openSchema.parse(await this.request("/status"));
    const closed: z.infer<typeof tradeSchema>[] = [];
    let total: number | undefined;
    for (let offset = 0; ; offset += 500) {
      const page = closedSchema.parse(
        await this.request(
          `/trades?limit=500&offset=${offset}&order_by_id=true`,
        ),
      );
      total ??= page.total_trades;
      if (total > 100000)
        throw new Error(
          "Freqtrade history exceeds the 100000-trade safety limit",
        );
      if (page.offset !== offset || page.total_trades !== total)
        throw new Error(
          "Freqtrade history changed during pagination; retry after settlement",
        );
      closed.push(...page.trades);
      if (closed.length >= total) break;
      if (page.trades.length !== 500)
        throw new Error("Incomplete Freqtrade history page");
    }
    if (new Set(closed.map((t) => t.trade_id)).size !== total)
      throw new Error("Incomplete or duplicate Freqtrade trade history");
    // A trade can close between the two API calls. Count its latest record once.
    const trades = [
      ...new Map(
        [...open, ...closed].map((trade) => [trade.trade_id, trade]),
      ).values(),
    ];
    const balances: Record<string, bigint> = {};
    for (const trade of trades) {
      const market = this.markets.find(
        (m) => `${m.base}/${m.quote}`.toUpperCase() === trade.pair,
      );
      if (!market) throw new Error(`Unexpected Freqtrade pair ${trade.pair}`);
      for (const order of trade.orders) {
        if (!order.filled) continue;
        const amount = fixed(order.filled);
        const price = fixed(order.average ?? order.safe_price ?? 0);
        const quote =
          order.cost === undefined
            ? (amount * price) / 100000000n
            : fixed(order.cost);
        if (price <= 0n) throw new Error("Filled Freqtrade order has no price");
        applyFill(balances, market, order.ft_order_side, amount, quote);
      }
    }
    return balances;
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
/** One process per quote currency; all processes trade the same simulated account. */
export class FreqtradeAdapter implements BotAdapter {
  private workers: FreqtradeWorker[] = [];
  private initial: Record<string, bigint> = {};
  private started = false;
  async start(env: BotEnvironment): Promise<void> {
    if (this.started) throw new Error("Freqtrade adapter already started");
    const markets = adapterMarkets(env);
    const groups = new Map<string, MarketSpec[]>();
    for (const market of markets)
      groups.set(market.quote, [...(groups.get(market.quote) ?? []), market]);
    if (
      groups.size > 1 &&
      [...groups.keys()].some((quote) => !env.sessions?.[quote])
    )
      throw new Error(
        "Multiple quote currencies require separate REST sessions",
      );
    this.started = true;
    try {
      const balances = z
        .array(z.object({ currency: z.string(), amount: z.string() }))
        .parse(await new GeminiClient(env, 5000).post("/v1/balances"));
      this.initial = initialBalances(balances);
      for (const [quote, group] of groups) {
        const worker = new FreqtradeWorker(group);
        this.workers.push(worker);
        await worker.start({ ...env, ...env.sessions?.[quote] });
      }
    } catch (error) {
      await this.stop();
      throw error;
    }
  }
  async quiesce(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.quiesce()));
  }
  async position(): Promise<Record<string, string>> {
    const balances = { ...this.initial };
    for (const worker of this.workers)
      for (const [asset, delta] of Object.entries(await worker.position()))
        balances[asset] = (balances[asset] ?? 0n) + delta;
    return positionStrings(balances);
  }
  async stop(): Promise<void> {
    const workers = this.workers.splice(0);
    const results = await Promise.allSettled(
      workers.map((worker) => worker.stop()),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
}
export function createBot(): BotAdapter {
  return new FreqtradeAdapter();
}
