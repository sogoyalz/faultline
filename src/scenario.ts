import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";
import { units } from "../bots/shared/money.js";
import {
  CURRENCIES,
  MARKETS,
  assetsOf,
  marketSymbols,
  step,
} from "./exchange/markets.js";

const positive = z
  .string()
  .regex(/^\d+(\.\d{1,8})?$/)
  .refine((v) => units(v) > 0n);
const count = z.number().int().positive().max(1_000_000);
const requestFault = z
  .object({
    type: z.enum(["lost_ack", "late_ack", "error_after_accept", "rate_limit"]),
    on: z.literal("order_new").default("order_new"),
    every: count.default(5),
    limit: count.default(4),
    probability: z.number().min(0).max(1).default(1),
    delay_ms: count.default(200),
    index: z.number().int().nonnegative().optional(),
  })
  .strict();
const streamFault = z
  .object({
    type: z.enum([
      "frozen_prices",
      "silent_disconnect",
      "dropped_order_events",
    ]),
    after_intent: count,
    for_ticks: count.default(150),
    /** frozen_prices only: freeze one market instead of all of them. */
    symbol: z.enum(marketSymbols).optional(),
    index: z.number().int().nonnegative().optional(),
  })
  .strict();
export const faultSchema = z.union([requestFault, streamFault]);
export type Fault = z.infer<typeof faultSchema>;
export const rules = ["at_most_once", "position", "stale_prices"] as const;
const decimal8 = z.string().regex(/^\d+(\.\d{1,8})?$/);
const marketSchema = z
  .object({
    symbol: z.enum(marketSymbols).default("btcusd"),
    /** Defaults to the market's catalog price. */
    start_price: positive.optional(),
    liquidity: positive.default("1.0"),
    /** Price move per tick, up or down at random. */
    price_step: decimal8.default("0"),
  })
  .strict();
/**
 * `market` (one market, the original format) is accepted and converted to
 * `markets`.
 */
const legacyMarket = (input: unknown): unknown => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (!("market" in record)) return input;
  if ("markets" in record) return { ...record, markets: "conflict" };
  const { market, ...rest } = record;
  return { ...rest, markets: [market] };
};
export const scenarioSchema = z.preprocess(
  legacyMarket,
  z
    .object({
      name: z.string().min(1).max(100),
      seed: z.number().int().min(0).max(4294967295).default(42),
      markets: z
        .array(marketSchema, {
          error: "Use either market or markets, not both",
        })
        .min(1)
        .max(Object.keys(MARKETS).length)
        .default([{ symbol: "btcusd", liquidity: "1.0", price_step: "0" }]),
      /** Starting account balances by asset; unlisted assets use defaults. */
      balances: z.record(z.string(), decimal8).default({}),
      workload: z
        .object({
          intents: count.default(20),
          amount: positive.default("0.001"),
          side: z.enum(["buy", "sell"]).default("buy"),
          ticks_per_intent: count.default(1),
          /** Markets intents rotate through; defaults to every scenario market. */
          symbols: z.array(z.enum(marketSymbols)).min(1).optional(),
        })
        .strict()
        .default({
          intents: 20,
          amount: "0.001",
          side: "buy",
          ticks_per_intent: 1,
        }),
      faults: z.array(faultSchema).max(100).default([]),
      settle_ms: z.number().int().min(0).max(300000).default(30000),
      tick_ms: count.default(100),
      stale_ms: count.default(10000),
      timeout_ms: count.default(100),
      check: z
        .array(z.enum(rules))
        .min(1)
        .default([...rules]),
    })
    .strict()
    .superRefine((s, ctx) => {
      const issue = (message: string) =>
        ctx.addIssue({ code: "custom", message });
      const symbols = s.markets.map((m) => m.symbol);
      if (new Set(symbols).size !== symbols.length)
        issue("Each market may appear once");
      for (const market of s.markets) {
        const rules = MARKETS[market.symbol]!;
        const tick = step(rules.priceDecimals);
        if (units(market.liquidity) % step(rules.amountDecimals) !== 0n)
          issue(`${market.symbol} liquidity exceeds amount precision`);
        if (market.start_price && units(market.start_price) % tick !== 0n)
          issue(
            `${market.symbol} start_price must be a multiple of ${rules.details.quote_increment}`,
          );
        if (units(market.price_step) % tick !== 0n)
          issue(
            `${market.symbol} price_step must be a multiple of ${rules.details.quote_increment}`,
          );
      }
      for (const symbol of s.workload.symbols ?? symbols) {
        const rules = MARKETS[symbol]!;
        if (!symbols.includes(symbol))
          issue(`workload symbol ${symbol} is not one of the scenario markets`);
        const amount = units(s.workload.amount);
        if (
          amount < units(rules.minOrder) ||
          amount % step(rules.amountDecimals) !== 0n
        )
          issue(
            `amount must be at least ${rules.minOrder} ${rules.base.toUpperCase()} with ${rules.amountDecimals} decimals for ${symbol}`,
          );
      }
      const assets = assetsOf(symbols);
      for (const asset of Object.keys(s.balances))
        if (!assets.includes(asset))
          issue(`balances lists ${asset}, which no scenario market trades`);
      for (const fault of s.faults)
        if ("symbol" in fault && fault.symbol) {
          if (fault.type !== "frozen_prices")
            issue("Only frozen_prices accepts a symbol");
          if (!symbols.includes(fault.symbol))
            issue(`Fault symbol ${fault.symbol} is not a scenario market`);
        }
      const ids = s.faults.map((f, i) => f.index ?? i);
      if (new Set(ids).size !== ids.length)
        issue("Fault indexes must be unique");
    }),
);
export type Scenario = z.infer<typeof scenarioSchema>;
export async function loadScenario(path: string): Promise<Scenario> {
  return scenarioSchema.parse(parse(await readFile(path, "utf8")));
}

/** Resolved settings of one scenario market. */
export interface MarketSettings {
  symbol: string;
  startPrice: bigint;
  liquidity: bigint;
  priceStep: bigint;
}
export function marketSettings(scenario: Scenario): MarketSettings[] {
  return scenario.markets.map((m) => ({
    symbol: m.symbol,
    startPrice: units(m.start_price ?? MARKETS[m.symbol]!.defaultPrice),
    liquidity: units(m.liquidity),
    priceStep: units(m.price_step),
  }));
}
/** Starting balance of every asset the scenario's markets trade. */
export function startingBalances(scenario: Scenario): Record<string, bigint> {
  return Object.fromEntries(
    assetsOf(scenario.markets.map((m) => m.symbol)).map((asset) => [
      asset,
      units(scenario.balances[asset] ?? CURRENCIES[asset]!.balance),
    ]),
  );
}
/** Market of the given 1-based intent. */
export function intentSymbol(scenario: Scenario, intent: number): string {
  const symbols =
    scenario.workload.symbols ?? scenario.markets.map((m) => m.symbol);
  return symbols[(intent - 1) % symbols.length]!;
}
