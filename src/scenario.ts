import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";
import { units } from "../bots/shared/money.js";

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
    index: z.number().int().nonnegative().optional(),
  })
  .strict();
export const faultSchema = z.union([requestFault, streamFault]);
export type Fault = z.infer<typeof faultSchema>;
export const rules = ["at_most_once", "position", "stale_prices"] as const;
export const scenarioSchema = z
  .object({
    name: z.string().min(1).max(100),
    seed: z.number().int().min(0).max(4294967295).default(42),
    market: z
      .object({
        symbol: z.literal("btcusd").default("btcusd"),
        start_price: positive.default("60000.00"),
        liquidity: positive.default("1.0"),
        price_step: z
          .string()
          .regex(/^\d+(\.\d{1,2})?$/)
          .default("0.00"),
      })
      .strict()
      .default({
        symbol: "btcusd",
        start_price: "60000.00",
        liquidity: "1.0",
        price_step: "0.00",
      }),
    workload: z
      .object({
        intents: count.default(20),
        amount: positive.default("0.001"),
        side: z.enum(["buy", "sell"]).default("buy"),
        ticks_per_intent: count.default(1),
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
    if (units(s.market.start_price) % 1000000n !== 0n)
      ctx.addIssue({
        code: "custom",
        message: "start_price must use USD cent ticks",
      });
    if (units(s.workload.amount) < 1000n)
      ctx.addIssue({
        code: "custom",
        message: "amount must be at least 0.00001 BTC",
      });
    const ids = s.faults.map((f, i) => f.index ?? i);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: "custom", message: "Fault indexes must be unique" });
  });
export type Scenario = z.infer<typeof scenarioSchema>;
export async function loadScenario(path: string): Promise<Scenario> {
  return scenarioSchema.parse(parse(await readFile(path, "utf8")));
}
