import { z } from "zod";
import { units, decimal } from "../../bots/shared/money.js";
import { Ledger, type Asset } from "./ledger.js";
import type { History } from "../history/index.js";
const input = z.object({
  client_order_id: z.string().min(1).max(100),
  symbol: z.literal("btcusd"),
  side: z.enum(["buy", "sell"]),
  amount: z.string(),
  price: z.string(),
  type: z.literal("exchange limit"),
  options: z.array(z.literal("immediate-or-cancel")).max(1).default([]),
});
export interface ExchangeOrder {
  order_id: string;
  id: string;
  client_order_id: string;
  symbol: "btcusd";
  exchange: "gemini";
  side: "buy" | "sell";
  type: "exchange limit";
  price: string;
  original_amount: string;
  remaining_amount: string;
  executed_amount: string;
  avg_execution_price: string;
  is_live: boolean;
  is_cancelled: boolean;
  was_forced: false;
  options: string[];
}
interface Stored {
  reply: ExchangeOrder;
  remaining: bigint;
  limit: bigint;
  reserve: bigint;
  executedValue: bigint;
  asset: Asset;
  intent_id?: string;
}
export class Book {
  readonly orders = new Map<string, Stored>();
  readonly trades: Record<string, unknown>[] = [];
  constructor(
    readonly ledger: Ledger,
    private history: History,
    public price: bigint,
    private liquidity: bigint,
  ) {}
  create(payload: unknown, intent_id?: string): ExchangeOrder {
    const parsed = input.safeParse(payload);
    if (!parsed.success) throw new Error("InvalidOrder");
    const p = parsed.data;
    const amount = units(p.amount),
      price = units(p.price);
    if (amount < 10000n || price <= 0n || price % 1000000n !== 0n)
      throw new Error("InvalidPriceOrQuantity");
    const asset = p.side === "buy" ? "usd" : "btc";
    const reserve = p.side === "buy" ? (amount * price) / 100000000n : amount;
    this.ledger.reserve(asset, reserve);
    const id = String(this.orders.size + 1);
    const reply: ExchangeOrder = {
      order_id: id,
      id,
      client_order_id: p.client_order_id,
      symbol: "btcusd",
      exchange: "gemini",
      side: p.side,
      type: p.type,
      price: p.price,
      original_amount: decimal(amount),
      remaining_amount: decimal(amount),
      executed_amount: "0.00000000",
      avg_execution_price: "0.00000000",
      is_live: true,
      is_cancelled: false,
      was_forced: false,
      options: p.options,
    };
    const order: Stored = {
      reply,
      remaining: amount,
      limit: price,
      reserve,
      executedValue: 0n,
      asset,
      intent_id,
    };
    this.orders.set(id, order);
    this.history.add("order_accepted", { ...reply, intent_id });
    this.match(order);
    if (p.options.includes("immediate-or-cancel") && order.remaining > 0n)
      this.cancel(id);
    return { ...reply };
  }
  private match(order: Stored): void {
    const r = order.reply;
    if (
      !r.is_live ||
      (r.side === "buy" ? order.limit < this.price : order.limit > this.price)
    )
      return;
    const amount =
      order.remaining < this.liquidity ? order.remaining : this.liquidity;
    const quote = (amount * this.price) / 100000000n;
    if (
      r.side === "buy"
        ? this.ledger.counterparty.btc < amount
        : this.ledger.counterparty.usd < quote
    )
      return;
    // Release the old reservation, fill, then reserve the remaining limit value.
    this.ledger.release(order.asset, order.reserve);
    try {
      this.ledger.fill(r.side, amount, this.price);
    } catch (error) {
      this.ledger.reserve(order.asset, order.reserve);
      throw error;
    }
    const previous = units(r.executed_amount);
    const total = previous + amount;
    order.executedValue += amount * this.price;
    order.remaining -= amount;
    order.reserve =
      r.side === "buy"
        ? (order.remaining * order.limit) / 100000000n
        : order.remaining;
    this.ledger.reserve(order.asset, order.reserve);
    r.executed_amount = decimal(total);
    r.avg_execution_price = decimal(order.executedValue / total);
    r.remaining_amount = decimal(order.remaining);
    r.is_live = order.remaining > 0n;
    const trade = {
      tid: this.trades.length + 1,
      order_id: r.order_id,
      client_order_id: r.client_order_id,
      symbol: r.symbol,
      type: r.side,
      amount: decimal(amount),
      price: decimal(this.price),
      fee_amount: "0",
      fee_currency: "USD",
      intent_id: order.intent_id,
    };
    this.trades.push(trade);
    this.history.add("fill", trade);
  }
  tick(price: bigint): void {
    this.price = price;
    // Price priority, then numeric order ID (arrival order), separately per side.
    const active = [...this.orders.values()]
      .filter((o) => o.reply.is_live)
      .sort((a, b) =>
        a.reply.side !== b.reply.side
          ? a.reply.side === "buy"
            ? -1
            : 1
          : a.limit !== b.limit
            ? a.reply.side === "buy"
              ? a.limit > b.limit
                ? -1
                : 1
              : a.limit < b.limit
                ? -1
                : 1
            : Number(a.reply.order_id) - Number(b.reply.order_id),
      );
    for (const order of active) this.match(order);
  }
  status(payload: Record<string, unknown>): ExchangeOrder {
    if (Boolean(payload.order_id) === Boolean(payload.client_order_id))
      throw new Error("InvalidOrderLookup");
    const order = payload.order_id
      ? this.orders.get(String(payload.order_id))
      : [...this.orders.values()].find(
          (o) => o.reply.client_order_id === payload.client_order_id,
        );
    if (!order) throw new Error("OrderNotFound");
    return { ...order.reply };
  }
  cancel(id: string): ExchangeOrder {
    const order = this.orders.get(id);
    if (!order) throw new Error("OrderNotFound");
    if (order.reply.is_live) {
      this.ledger.release(order.asset, order.reserve);
      order.reserve = 0n;
      order.reply.is_live = false;
      order.reply.is_cancelled = true;
      this.history.add("order_cancelled", { order_id: id });
    }
    return { ...order.reply };
  }
  active(): ExchangeOrder[] {
    return [...this.orders.values()]
      .filter((o) => o.reply.is_live)
      .map((o) => ({ ...o.reply }));
  }
}
