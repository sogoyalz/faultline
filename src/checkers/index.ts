import { z } from "zod";
import type { Entry } from "../history/index.js";
import { units } from "../../bots/shared/money.js";
const balance = z.string().regex(/^\d+(\.\d{1,8})?$/);
export const finalSchema = z.object({
  bot: z.record(z.string(), balance),
  exchange: z.record(z.string(), balance),
  stale_ms: z.number().positive(),
  control_executions: z.number().int().nonnegative().optional(),
  control_market_executions: z
    .record(z.string(), z.number().int().nonnegative())
    .optional(),
});
export type FinalState = z.infer<typeof finalSchema>;
export interface Verdict {
  rule: "at_most_once" | "position" | "stale_prices";
  pass: boolean;
  evidence: number[];
  note?: string;
  certainty?: "proven" | "suspected";
  recovery_ms?: number | null;
  /** Longest observed span (run time) when bot and exchange holdings differed. */
  longest_divergence_ms?: number;
}
export function atMostOnce(history: Entry[]): Verdict {
  const byIntent = new Map<string, Map<string, number[]>>();
  for (const e of history)
    if (e.event === "fill") {
      const id = e.data.intent_id;
      if (typeof id !== "string")
        throw new Error("Cannot prove at-most-once without intent attribution");
      const amount = units(String(e.data.amount));
      if (amount === 0n) continue;
      let orders = byIntent.get(id);
      if (!orders) {
        orders = new Map();
        byIntent.set(id, orders);
      }
      const order = String(e.data.order_id);
      orders.set(order, [...(orders.get(order) ?? []), e.seq]);
    }
  const duplicates = [...byIntent.entries()].filter(
    ([, orders]) => orders.size > 1,
  );
  return {
    rule: "at_most_once",
    pass: duplicates.length === 0,
    evidence: duplicates.flatMap(([, orders]) => [...orders.values()].flat()),
    note: duplicates.length
      ? `${duplicates.length} intent(s) executed as multiple orders`
      : "No intent executed as multiple orders",
  };
}
/**
 * Longest span, in run time, between a sample where holdings differed and the
 * next sample where they agreed (or the last sample, if they never did).
 * Undefined when no timed sample ever differed. Resolution is the sampling
 * interval.
 */
export function longestDivergence(history: Entry[]): number | undefined {
  const timeline = history.filter(
    (e) =>
      (e.event === "position_watch" || e.event === "position_sample") &&
      typeof e.data.run_ms === "number",
  );
  let start: number | undefined;
  let longest: number | undefined;
  for (const sample of timeline) {
    const time = sample.data.run_ms as number;
    if (sample.data.matches === false) start ??= time;
    else if (start !== undefined) {
      longest = Math.max(longest ?? 0, time - start);
      start = undefined;
    }
  }
  if (start !== undefined)
    longest = Math.max(
      longest ?? 0,
      (timeline.at(-1)!.data.run_ms as number) - start,
    );
  return longest;
}
export function position(history: Entry[], final: FinalState): Verdict {
  final = finalSchema.parse(final);
  const assets = new Set([
    ...Object.keys(final.bot),
    ...Object.keys(final.exchange),
  ]);
  const mismatches = [...assets].filter(
    (asset) =>
      final.bot[asset] === undefined ||
      final.exchange[asset] === undefined ||
      (final.bot[asset] !== final.exchange[asset] &&
        units(final.bot[asset]!) !== units(final.exchange[asset]!)),
  );
  const samples = history.filter((e) => e.event === "position_sample");
  let mismatchSeen = false;
  let recovery: number | null = null;
  for (const sample of samples) {
    if (sample.data.matches === false) {
      mismatchSeen = true;
      recovery = null;
    } else if (
      sample.data.matches === true &&
      mismatchSeen &&
      recovery === null
    )
      recovery = Number(sample.data.elapsed_ms);
  }
  const divergence = longestDivergence(history);
  return {
    ...(mismatchSeen
      ? { recovery_ms: mismatches.length ? null : recovery }
      : {}),
    ...(divergence !== undefined ? { longest_divergence_ms: divergence } : {}),
    rule: "position",
    pass: mismatches.length === 0,
    evidence: mismatches.length
      ? history.filter((e) => e.event === "final_state").map((e) => e.seq)
      : [],
    note: mismatches.length
      ? `Position differs for ${mismatches.join(", ")}`
      : "Positions agree after settlement",
  };
}
/** Lowercase market of an order request, from REST or WebSocket fields. */
function orderSymbol(entry: Entry): string | undefined {
  const payload = entry.data.payload;
  if (!payload || typeof payload !== "object") return undefined;
  const symbol = (payload as Record<string, unknown>).symbol;
  return typeof symbol === "string" ? symbol.toLowerCase() : undefined;
}
/**
 * An order fails when no price of its market was delivered within `threshold`
 * logical milliseconds. Price entries without a symbol (older histories) count
 * for every market.
 */
export function stalePrices(history: Entry[], threshold: number): Verdict {
  let anyMarket = -Infinity;
  const latest = new Map<string, number>();
  const evidence: number[] = [];
  for (const e of history) {
    if (e.event === "price") {
      if (typeof e.data.symbol === "string") latest.set(e.data.symbol, e.t_ms);
      else anyMarket = e.t_ms;
    }
    if (
      e.event === "request" &&
      (e.data.endpoint === "/v1/order/new" ||
        e.data.endpoint === "ws:order.place")
    ) {
      const symbol = orderSymbol(e);
      const market = symbol === undefined ? undefined : latest.get(symbol);
      const fresh = Math.max(anyMarket, market ?? -Infinity);
      if (e.t_ms - fresh > threshold) evidence.push(e.seq);
    }
  }
  return {
    rule: "stale_prices",
    pass: evidence.length === 0,
    evidence,
    note: evidence.length
      ? "Orders submitted without a fresh price"
      : "No orders submitted on stale prices",
  };
}
export function check(history: Entry[], final?: FinalState): Verdict[] {
  const saved = finalSchema.parse(
    final ?? history.findLast((e) => e.event === "final_state")?.data,
  );
  if (
    saved.control_executions === undefined &&
    !history.some((e) => e.event === "intent")
  )
    throw new Error("History has no workload intents");
  const intents = new Set(
    history.filter((e) => e.event === "intent").map((e) => e.data.id),
  );
  for (const entry of history) {
    if (
      saved.control_executions === undefined &&
      entry.event === "fill" &&
      (!intents.has(entry.data.intent_id) ||
        typeof entry.data.order_id !== "string" ||
        !entry.data.order_id)
    )
      throw new Error("Fill has invalid order or intent attribution");
  }
  return [
    saved.control_executions === undefined
      ? atMostOnce(history)
      : compareControl(
          history,
          saved.control_executions,
          saved.control_market_executions,
        ),
    position(history, saved),
    stalePrices(history, saved.stale_ms),
  ];
}

const executedFills = (history: Entry[]): Entry[] =>
  history.filter(
    (e) => e.event === "fill" && units(String(e.data.amount)) > 0n,
  );
/** Distinct orders with a positive executed amount. */
export const executedOrders = (history: Entry[]): number =>
  new Set(executedFills(history).map((e) => String(e.data.order_id))).size;
/** Count each market separately so activity in one cannot hide duplicates in another. */
export function executionsByMarket(history: Entry[]): Record<string, number> {
  const markets = new Map<string, Set<string>>();
  for (const fill of executedFills(history)) {
    if (typeof fill.data.symbol !== "string")
      throw new Error("Fill has no market symbol");
    const symbol = fill.data.symbol.toLowerCase();
    const orders = markets.get(symbol) ?? new Set<string>();
    orders.add(String(fill.data.order_id));
    markets.set(symbol, orders);
  }
  return Object.fromEntries(
    [...markets].map(([symbol, orders]) => [symbol, orders.size]),
  );
}
export function compareControl(
  history: Entry[],
  baseline: number,
  byMarket?: Record<string, number>,
): Verdict {
  const fills = executedFills(history);
  const count = executedOrders(history);
  const actual = byMarket ? executionsByMarket(history) : {};
  const excess = Object.entries(actual).filter(
    ([symbol, count]) =>
      count > (Object.hasOwn(byMarket!, symbol) ? byMarket![symbol]! : 0),
  );
  const suspected = count > baseline || excess.length > 0;
  return {
    rule: "at_most_once",
    pass: !suspected,
    certainty: "suspected",
    evidence: suspected ? fills.map((e) => e.seq) : [],
    note: `${count} executed orders versus ${baseline} in the fault-free control. ${excess.length ? `Market excess: ${excess.map(([symbol, count]) => `${symbol}=${count}`).join(", ")}. ` : ""}${suspected ? "Suspected duplicate; strategy changes can also increase executions." : "No excess executions observed; intent-level uniqueness is not proven."}`,
  };
}
