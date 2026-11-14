import type { BotEnvironment } from "./types.js";
import { MARKETS, type MarketSpec } from "../src/exchange/markets.js";
import { decimal, units } from "../bots/shared/money.js";

/** Resolve only supported markets before launching any external process. */
export function adapterMarkets(env: BotEnvironment): MarketSpec[] {
  const symbols = env.symbols ?? ["btcusd"];
  if (!symbols.length || new Set(symbols).size !== symbols.length)
    throw new Error("Adapter markets must be nonempty and unique");
  return symbols.map((symbol) => {
    const spec = Object.hasOwn(MARKETS, symbol) ? MARKETS[symbol] : undefined;
    if (!spec) throw new Error(`Unsupported adapter market ${symbol}`);
    return spec;
  });
}

/** Apply only fills the external bot reports, never exchange-side truth. */
export function applyFill(
  balances: Record<string, bigint>,
  market: MarketSpec,
  side: "buy" | "sell",
  amount: bigint,
  value: bigint,
): void {
  if (amount < 0n || value < 0n) throw new Error("Invalid reported fill");
  const sign = side === "buy" ? 1n : -1n;
  balances[market.base] = (balances[market.base] ?? 0n) + sign * amount;
  balances[market.quote] = (balances[market.quote] ?? 0n) - sign * value;
}
export function positionStrings(
  balances: Record<string, bigint>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(balances).map(([asset, value]) => [asset, decimal(value)]),
  );
}
export function initialBalances(
  rows: { currency: string; amount: string }[],
): Record<string, bigint> {
  return Object.fromEntries(
    rows.map((row) => [row.currency.toLowerCase(), units(row.amount)]),
  );
}
