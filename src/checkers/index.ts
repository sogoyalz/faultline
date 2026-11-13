import { z } from "zod";
import type { Entry } from "../history/index.js";
import { units } from "../../bots/shared/money.js";
const balance = z.string().regex(/^\d+(\.\d{1,8})?$/);
export const finalSchema = z.object({
  bot: z.record(z.string(), balance),
  exchange: z.record(z.string(), balance),
  stale_ms: z.number().positive(),
});
export type FinalState = z.infer<typeof finalSchema>;
export interface Verdict {
  rule: "at_most_once" | "position" | "stale_prices";
  pass: boolean;
  evidence: number[];
  note?: string;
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
  return {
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
export function stalePrices(history: Entry[], threshold: number): Verdict {
  let last = -Infinity;
  const evidence: number[] = [];
  for (const e of history) {
    if (e.event === "price") last = e.t_ms;
    if (
      e.event === "request" &&
      e.data.endpoint === "/v1/order/new" &&
      e.t_ms - last > threshold
    )
      evidence.push(e.seq);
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
  if (!history.some((e) => e.event === "intent"))
    throw new Error("History has no workload intents");
  const intents = new Set(
    history.filter((e) => e.event === "intent").map((e) => e.data.id),
  );
  for (const entry of history) {
    if (
      entry.event === "fill" &&
      (!intents.has(entry.data.intent_id) ||
        typeof entry.data.order_id !== "string" ||
        !entry.data.order_id)
    )
      throw new Error("Fill has invalid order or intent attribution");
  }
  return [
    atMostOnce(history),
    position(history, saved),
    stalePrices(history, saved.stale_ms),
  ];
}
