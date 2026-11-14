import WebSocket from "ws";
import { z } from "zod";
import type {
  BotAdapter,
  BotEnvironment,
  BotOptions,
  Intent,
} from "../../adapters/types.js";
import {
  ExchangeTransportError,
  GeminiClient,
  safeUrl,
  type Order,
} from "./client.js";
import { decimal, units } from "./money.js";

const update = z.object({
  type: z.literal("update"),
  events: z.array(z.object({ type: z.string(), price: z.string().optional() })),
});
export class MarketUnavailableError extends Error {}
/** Quote assets, longest first, used to split a symbol such as `ethbtc`. */
const QUOTES = ["usdt", "gusd", "usd", "btc", "eth"];
export function splitSymbol(symbol: string): { base: string; quote: string } {
  const quote = QUOTES.find(
    (q) => symbol.endsWith(q) && symbol.length > q.length,
  );
  if (!quote) throw new Error(`Unsupported symbol ${symbol}`);
  return { base: symbol.slice(0, -quote.length), quote };
}
interface Feed {
  socket: WebSocket;
  price?: string;
  at: number;
  connected: boolean;
}
export abstract class SampleBot implements BotAdapter {
  protected client!: GeminiClient;
  protected running = false;
  protected readonly options: Required<BotOptions>;
  /** One version 1 price stream per market. */
  private feeds = new Map<string, Feed>();
  private queue: Promise<void> = Promise.resolve();
  private positions = new Map<string, bigint>();
  private observed = new Map<string, Map<string, bigint>>();
  constructor(options: BotOptions = {}) {
    this.options = {
      timeoutMs: 1000,
      startupTimeoutMs: 5000,
      staleMs: 10000,
      attempts: 3,
      retryMs: 100,
      now: () => performance.now(),
      ...options,
    };
    for (const key of [
      "timeoutMs",
      "startupTimeoutMs",
      "staleMs",
      "attempts",
      "retryMs",
    ] as const) {
      if (
        !Number.isSafeInteger(this.options[key]) ||
        this.options[key] < (key === "retryMs" ? 0 : 1)
      )
        throw new Error(`Invalid ${key}`);
    }
  }
  async start(env: BotEnvironment): Promise<void> {
    if (this.running || this.feeds.size)
      throw new Error(
        "Bot already started; create a fresh instance for each run",
      );
    safeUrl(env.wsUrl, ["ws:", "wss:"]);
    this.client = new GeminiClient(env, this.options.timeoutMs);
    // The balance read is side-effect free, so transient transport failures are retried.
    let raw: unknown;
    for (let attempt = 1; ; attempt++) {
      try {
        raw = await this.client.post("/v1/balances");
        break;
      } catch (error) {
        if (
          !(error instanceof ExchangeTransportError) ||
          attempt >= this.options.attempts
        )
          throw error;
        await new Promise((r) => setTimeout(r, this.options.retryMs));
      }
    }
    const balances = z
      .array(z.object({ currency: z.string(), amount: z.string() }))
      .parse(raw);
    for (const balance of balances)
      this.positions.set(balance.currency.toLowerCase(), units(balance.amount));
    const symbols = env.symbols?.length ? env.symbols : ["btcusd"];
    for (const symbol of symbols) {
      if (!/^[a-z]{6,10}$/.test(symbol)) throw new Error("Invalid symbol");
      const url = env.wsUrl.replace(/\/[a-z]+$/, `/${symbol}`);
      await this.connect(symbol, url);
    }
    this.running = true;
  }
  /** Opens a market's price stream and waits for its first price. */
  private async connect(symbol: string, url: string): Promise<void> {
    const socket = new WebSocket(url, { followRedirects: false });
    const feed: Feed = { socket, at: -Infinity, connected: false };
    this.feeds.set(symbol, feed);
    socket.on("message", (data) => {
      try {
        const message = update.parse(JSON.parse(data.toString()));
        for (const event of message.events) {
          if (
            event.type === "trade" &&
            event.price &&
            units(event.price) > 0n
          ) {
            feed.price = event.price;
            feed.at = this.options.now();
          }
        }
      } catch {
        /* Malformed messages and heartbeats never refresh price freshness. */
      }
    });
    socket.on("close", () => {
      feed.connected = false;
    });
    socket.on("error", () => {
      feed.connected = false;
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error("Price stream connection timed out"));
      }, this.options.startupTimeoutMs);
      socket.once("open", () => {
        clearTimeout(timer);
        feed.connected = true;
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.once("close", () => {
        clearTimeout(timer);
        reject(new Error("Price stream closed before open"));
      });
    });
    if (!feed.price) {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          socket.off("message", ready);
          socket.off("close", closed);
          if (error) reject(error);
          else resolve();
        };
        const ready = () => {
          if (feed.price) finish();
        };
        const closed = () =>
          finish(
            new MarketUnavailableError(
              "Price stream closed before its first price",
            ),
          );
        const timer = setTimeout(() => {
          finish(
            new MarketUnavailableError("No initial market price received"),
          );
          socket.terminate();
        }, this.options.startupTimeoutMs);
        socket.on("message", ready);
        socket.once("close", closed);
        ready();
      });
    }
  }
  /** Whether the market's stream is connected and its price is fresh. */
  protected fresh(symbol: string): boolean {
    const feed = this.feeds.get(symbol);
    return (
      !!feed?.connected && this.options.now() - feed.at <= this.options.staleMs
    );
  }
  placeIntent(intent: Intent): Promise<void> {
    const work = this.queue.then(async () => {
      if (!this.running) throw new Error("Bot is stopped");
      if (
        !/^[A-Za-z0-9_-]{1,64}$/.test(intent.id) ||
        !["buy", "sell"].includes(intent.side) ||
        (intent.symbol !== undefined && !this.feeds.has(intent.symbol)) ||
        units(intent.amount) <= 0n
      )
        throw new Error("Invalid intent");
      await this.execute(intent);
    });
    this.queue = work.catch(() => {});
    return work;
  }
  protected abstract execute(intent: Intent): Promise<void>;
  protected fields(intent: Intent, id: string): Record<string, unknown> {
    const symbol = intent.symbol ?? "btcusd";
    const price = this.feeds.get(symbol)?.price;
    if (!price) throw new MarketUnavailableError("No market price received");
    return {
      client_order_id: id,
      symbol,
      side: intent.side,
      amount: intent.amount,
      price,
      type: "exchange limit",
      options: ["immediate-or-cancel"],
    };
  }
  protected record(order: Order): void {
    const { base, quote } = splitSymbol(order.symbol);
    const amount = units(order.executed_amount);
    const value = (amount * units(order.avg_execution_price)) / 100000000n;
    const sign = order.side === "buy" ? 1n : -1n;
    const next = new Map([
      [base, sign * amount],
      [quote, -sign * value],
    ]);
    const previous = this.observed.get(order.order_id) ?? new Map();
    for (const [asset, change] of next)
      this.positions.set(
        asset,
        (this.positions.get(asset) ?? 0n) +
          change -
          (previous.get(asset) ?? 0n),
      );
    this.observed.set(order.order_id, next);
  }
  async position(): Promise<Record<string, string>> {
    await this.queue;
    return Object.fromEntries(
      [...this.positions].map(([asset, value]) => [asset, decimal(value)]),
    );
  }
  protected async pause(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.options.retryMs));
  }
  async stop(): Promise<void> {
    this.running = false;
    await this.queue;
    for (const feed of this.feeds.values()) {
      feed.connected = false;
      feed.socket.terminate();
    }
  }
}
