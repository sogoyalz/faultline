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
export abstract class SampleBot implements BotAdapter {
  protected client!: GeminiClient;
  protected price?: string;
  protected lastPrice = -Infinity;
  protected connected = false;
  protected running = false;
  protected readonly options: Required<BotOptions>;
  private socket?: WebSocket;
  private queue: Promise<void> = Promise.resolve();
  private positions = { btc: 0n, usd: 0n };
  private observed = new Map<string, { btc: bigint; usd: bigint }>();
  constructor(options: BotOptions = {}) {
    this.options = {
      timeoutMs: 1000,
      staleMs: 10000,
      attempts: 3,
      retryMs: 100,
      now: () => performance.now(),
      ...options,
    };
    for (const key of [
      "timeoutMs",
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
    if (this.running || this.socket)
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
    for (const asset of ["btc", "usd"] as const) {
      this.positions[asset] = units(
        balances.find((b) => b.currency.toLowerCase() === asset)?.amount ?? "0",
      );
    }
    const socket = (this.socket = new WebSocket(env.wsUrl, {
      followRedirects: false,
    }));
    socket.on("message", (data) => {
      try {
        const message = update.parse(JSON.parse(data.toString()));
        for (const event of message.events) {
          if (
            event.type === "trade" &&
            event.price &&
            units(event.price) > 0n
          ) {
            this.price = event.price;
            this.lastPrice = this.options.now();
          }
        }
      } catch {
        /* Malformed messages and heartbeats never refresh price freshness. */
      }
    });
    socket.on("close", () => {
      this.connected = false;
    });
    socket.on("error", () => {
      this.connected = false;
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error("Price stream connection timed out"));
      }, this.options.timeoutMs);
      socket.once("open", () => {
        clearTimeout(timer);
        this.connected = true;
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
    if (!this.price) {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          socket.off("message", ready);
          socket.off("close", closed);
          if (error) reject(error);
          else resolve();
        };
        const ready = () => {
          if (this.price) finish();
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
        }, this.options.timeoutMs);
        socket.on("message", ready);
        socket.once("close", closed);
        ready();
      });
    }
    this.running = true;
  }
  placeIntent(intent: Intent): Promise<void> {
    const work = this.queue.then(async () => {
      if (!this.running) throw new Error("Bot is stopped");
      if (
        !/^[A-Za-z0-9_-]{1,64}$/.test(intent.id) ||
        !["buy", "sell"].includes(intent.side) ||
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
    if (!this.price)
      throw new MarketUnavailableError("No market price received");
    return {
      client_order_id: id,
      symbol: "btcusd",
      side: intent.side,
      amount: intent.amount,
      price: this.price,
      type: "exchange limit",
      options: ["immediate-or-cancel"],
    };
  }
  protected record(order: Order): void {
    const amount = units(order.executed_amount);
    const value = (amount * units(order.avg_execution_price)) / 100000000n;
    const sign = order.side === "buy" ? 1n : -1n;
    const next = { btc: sign * amount, usd: -sign * value };
    const previous = this.observed.get(order.order_id) ?? { btc: 0n, usd: 0n };
    this.positions.btc += next.btc - previous.btc;
    this.positions.usd += next.usd - previous.usd;
    this.observed.set(order.order_id, next);
  }
  async position(): Promise<Record<string, string>> {
    await this.queue;
    return {
      btc: decimal(this.positions.btc),
      usd: decimal(this.positions.usd),
    };
  }
  protected async pause(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.options.retryMs));
  }
  async stop(): Promise<void> {
    this.running = false;
    await this.queue;
    this.connected = false;
    this.socket?.terminate();
  }
}
