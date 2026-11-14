import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { Ledger } from "../src/exchange/ledger.js";
import { Book } from "../src/exchange/book.js";
import { History } from "../src/history/index.js";
import {
  atMostOnce,
  compareControl,
  position,
  stalePrices,
  check,
} from "../src/checkers/index.js";
import { Scheduler } from "../src/faults/index.js";
import { scenarioSchema } from "../src/scenario.js";
import { minimize } from "../src/shrink/index.js";
import { units } from "../bots/shared/money.js";
import { html, junit } from "../src/report/index.js";

const order = {
  client_order_id: "i-1",
  symbol: "btcusd",
  amount: "0.001",
  price: "60000.00",
  side: "buy",
  type: "exchange limit",
  options: ["immediate-or-cancel"],
};
function book(liquidity = "1") {
  const history = new History(() => 0);
  const ledger = new Ledger();
  return {
    history,
    ledger,
    book: new Book(ledger, history, units("60000"), units(liquidity)),
  };
}
describe("integer ledger and minimal book", () => {
  it("conserves both assets and never permits negative balances", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            buy: fc.boolean(),
            amount: fc.integer({ min: 1, max: 1000000 }),
            price: fc.integer({ min: 1, max: 10000000 }),
          }),
          { minLength: 1, maxLength: 100 },
        ),
        (trades) => {
          const ledger = new Ledger();
          const totals = {
            btc: ledger.balances.btc! + ledger.counterparty.btc!,
            usd: ledger.balances.usd! + ledger.counterparty.usd!,
          };
          for (const trade of trades) {
            try {
              ledger.fill(
                trade.buy ? "buy" : "sell",
                BigInt(trade.amount),
                BigInt(trade.price),
              );
            } catch {
              /* Rejections leave conservation intact. */
            }
            for (const asset of ["btc", "usd"] as const) {
              expect(ledger.balances[asset]).toBeGreaterThanOrEqual(0n);
              expect(
                ledger.balances[asset]! + ledger.counterparty[asset]!,
              ).toBe(totals[asset]);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
  it("partially fills IOC orders and releases the remainder", () => {
    const b = book("0.0004");
    const result = b.book.create(order, "i-1");
    expect(result.executed_amount).toBe("0.00040000");
    expect(result.is_cancelled).toBe(true);
    expect(result.is_live).toBe(false);
    expect(b.ledger.reserved.usd).toBe(0n);
    expect(b.ledger.position().btc).toBe("1.00040000");
  });
  it("reserves resting orders, matches on ticks, and cancels idempotently", () => {
    const b = book();
    const resting = b.book.create(
      { ...order, price: "59000", options: [] },
      "i-1",
    );
    expect(resting.is_live).toBe(true);
    expect(b.ledger.reserved.usd).toBe(units("59"));
    b.book.tick(units("59000"));
    expect(b.book.status({ order_id: resting.order_id }).executed_amount).toBe(
      "0.00100000",
    );
    expect(b.ledger.reserved.usd).toBe(0n);
    const cancel = b.book.create(
      { ...order, price: "58000", options: [] },
      "i-2",
    );
    expect(b.book.cancel(cancel.order_id).is_cancelled).toBe(true);
    b.book.cancel(cancel.order_id);
    expect(b.ledger.reserved.usd).toBe(0n);
  });
  it("rejects invalid amounts, tick sizes, unknown symbols, and overspending", () => {
    const b = book();
    for (const fields of [
      { amount: "0.000001" },
      { price: "60000.001" },
      { symbol: "ethusd" },
      { amount: "99999999" },
      { amount: "NaN" },
    ])
      expect(() => b.book.create({ ...order, ...fields })).toThrow();
    expect(b.book.orders.size).toBe(0);
    expect(b.ledger.reserved.usd).toBe(0n);
  });
  it("does not assume duplicate client IDs are idempotent", () => {
    const b = book();
    b.book.create(order, "i-1");
    b.book.create(order, "i-1");
    expect(atMostOnce(b.history.entries).pass).toBe(false);
  });
});
describe("pure checkers", () => {
  it("counts distinct executions, not partial fill notifications", () => {
    const h = new History(() => 0);
    h.add("fill", { intent_id: "a", order_id: "1", amount: "0.0004" });
    h.add("fill", { intent_id: "a", order_id: "1", amount: "0.0006" });
    h.add("fill", { intent_id: "b", order_id: "2", amount: "0.001" });
    expect(atMostOnce(h.entries).pass).toBe(true);
    h.add("fill", { intent_id: "a", order_id: "3", amount: "0.001" });
    expect(atMostOnce(h.entries).evidence).toEqual([1, 2, 4]);
  });
  it("ignores rejected orders and unfilled accepted orders", () => {
    const h = new History(() => 0);
    h.add("request", { endpoint: "/v1/order/new" });
    h.add("order_accepted", { order_id: "1" });
    h.add("reply", { status: 400 });
    expect(atMostOnce(h.entries).pass).toBe(true);
  });
  it("refuses un-attributed evidence or incomplete histories", () => {
    const h = new History(() => 0);
    h.add("fill", { order_id: "1", amount: "1" });
    expect(() => atMostOnce(h.entries)).toThrow("attribution");
    expect(() => check([])).toThrow();
  });
  it("compares numeric balances, reports missing assets and links final evidence", () => {
    const h = new History(() => 0);
    h.add("final_state");
    expect(
      position(h.entries, {
        bot: { btc: "1" },
        exchange: { btc: "1.00000000" },
        stale_ms: 10,
      }).pass,
    ).toBe(true);
    expect(
      position(h.entries, {
        bot: { btc: "1" },
        exchange: { btc: "2" },
        stale_ms: 10,
      }).evidence,
    ).toEqual([1]);
    expect(
      position(h.entries, { bot: {}, exchange: { btc: "0" }, stale_ms: 10 })
        .pass,
    ).toBe(false);
  });
  it("allows cancels and the exact freshness boundary, but rejects missing prices", () => {
    let time = 0;
    const h = new History(() => time);
    h.add("request", { endpoint: "/v1/order/new" });
    h.add("price");
    time = 10;
    h.add("request", { endpoint: "/v1/order/new" });
    time = 11;
    h.add("request", { endpoint: "/v1/order/cancel" });
    h.add("request", { endpoint: "/v1/order/new" });
    expect(stalePrices(h.entries, 10).evidence).toEqual([1, 5]);
  });
});
it("validates scenario keys, tick sizes and bounds", () => {
  expect(() =>
    scenarioSchema.parse({ name: "bad", faults: [{ type: "typo" }] }),
  ).toThrow();
  expect(() => scenarioSchema.parse({ name: "bad", seed: -1 })).toThrow();
  expect(() =>
    scenarioSchema.parse({ name: "bad", market: { start_price: "0.001" } }),
  ).toThrow();
  expect(() => scenarioSchema.parse({ name: "bad", unknown: true })).toThrow();
});
it("produces identical seeded decisions in 100 scripted runs", () => {
  const scenario = scenarioSchema.parse({
    name: "seeded",
    faults: [{ type: "lost_ack", every: 2, limit: 100, probability: 0.5 }],
  });
  const schedule = () => {
    const s = new Scheduler(42, scenario.faults);
    return Array.from(
      { length: 100 },
      (_, i) => s.request(i + 1)?.index ?? null,
    );
  };
  const expected = schedule();
  for (let i = 0; i < 100; i++) expect(schedule()).toEqual(expected);
  const extended = new Scheduler(42, [
    ...scenario.faults,
    ...scenarioSchema.parse({
      name: "x",
      faults: [{ type: "rate_limit", every: 3 }],
    }).faults,
  ]);
  expect(
    Array.from({ length: 100 }, (_, i) =>
      extended.request(i + 1)?.index === 0 ? 0 : null,
    ),
  ).toEqual(expected);
});
it("shrinks to a deletion-minimal cause including the zero-fault case", async () => {
  expect(
    await minimize([1, 2, 3, 4], async (items) => items.includes(3)),
  ).toEqual([3]);
  expect(await minimize([1, 2], async () => true)).toEqual([]);
});
it("escapes report content and emits actual failure counts in XML", () => {
  const result = {
    scenario: "<script>alert(1)</script>",
    seed: 42,
    bot: "naive",
    faults_fired: 1,
    verdicts: [
      { rule: "position" as const, pass: false, evidence: [1], note: "<bad>" },
    ],
    reproduced: "1/1",
    intent_errors: [],
  };
  expect(html(result, [])).not.toContain("<script>alert(1)</script>");
  expect(html(result, [])).toContain("&lt;script&gt;");
  expect(junit([result])).toContain('failures="1"');
});

it("records immutable history snapshots even when source objects mutate", () => {
  const history = new History(() => 0);
  const source = { orders: [{ amount: "1" }] };
  history.add("reply", source);
  source.orders[0]!.amount = "2";
  source.orders.push({ amount: "3" });
  expect(history.entries[0]!.data).toEqual({ orders: [{ amount: "1" }] });
});
it("rejects matching malformed positions instead of returning a false pass", () => {
  expect(() =>
    position([], {
      bot: { btc: "NaN" },
      exchange: { btc: "NaN" },
      stale_ms: 10,
    }),
  ).toThrow();
  expect(() =>
    check(
      [
        {
          seq: 1,
          t_ms: 0,
          dir: "internal",
          event: "intent",
          data: { id: "a" },
        },
      ],
      { bot: { btc: "NaN" }, exchange: { btc: "NaN" }, stale_ms: 10 },
    ),
  ).toThrow();
});
it("cancels an unfilled IOC when the counterparty has no liquidity", () => {
  const b = book();
  b.ledger.counterparty.btc = 0n;
  const result = b.book.create(order, "i-1");
  expect(result.executed_amount).toBe("0.00000000");
  expect(result.is_cancelled).toBe(true);
  expect(b.ledger.reserved.usd).toBe(0n);
  expect(b.ledger.balances.btc).toBe(units("1"));
});

it("uses exact accumulated execution value across differently priced partial fills", () => {
  const history = new History(() => 0);
  const ledger = new Ledger();
  const engine = new Book(
    ledger,
    history,
    units("60000.01"),
    units("0.00010001"),
  );
  const created = engine.create(
    { ...order, amount: "0.00030008", price: "70000", options: [] },
    "i-1",
  );
  engine.tick(units("60000.01"));
  engine.tick(units("60000.02"));
  engine.tick(units("60000.03"));
  const final = engine.status({ order_id: created.order_id });
  expect(final.avg_execution_price).toBe("60000.01333611");
  expect(final.is_live).toBe(false);
});

it("reports observed settlement recovery and resets it after a relapse", () => {
  const h = new History(() => 0);
  const final = { bot: { btc: "1" }, exchange: { btc: "1" }, stale_ms: 10 };
  h.add("position_sample", { elapsed_ms: 0, matches: false });
  h.add("position_sample", { elapsed_ms: 50, matches: true });
  expect(position(h.entries, final).recovery_ms).toBe(50);
  h.add("position_sample", { elapsed_ms: 100, matches: false });
  h.add("position_sample", { elapsed_ms: 150, matches: true });
  expect(position(h.entries, final).recovery_ms).toBe(150);
  expect(
    position(h.entries, { ...final, bot: { btc: "0" } }).recovery_ms,
  ).toBeNull();
});

it("measures the longest divergence across watched and settlement samples", () => {
  const h = new History(() => 0);
  const final = { bot: { btc: "1" }, exchange: { btc: "1" }, stale_ms: 10 };
  h.add("position_watch", { run_ms: 0, matches: true });
  h.add("position_watch", { run_ms: 100, matches: false });
  h.add("position_watch", { run_ms: 400, matches: true });
  h.add("position_watch", { run_ms: 500, matches: false });
  h.add("position_sample", { run_ms: 650, elapsed_ms: 0, matches: true });
  expect(position(h.entries, final).longest_divergence_ms).toBe(300);
  h.add("position_sample", { run_ms: 700, elapsed_ms: 50, matches: false });
  h.add("position_sample", { run_ms: 1700, elapsed_ms: 1050, matches: false });
  expect(position(h.entries, final).longest_divergence_ms).toBe(1000);
  const quiet = new History(() => 0);
  quiet.add("position_watch", { run_ms: 0, matches: true });
  expect(position(quiet.entries, final).longest_divergence_ms).toBeUndefined();
});

it("does not hide a market's duplicate behind another market's missing execution", () => {
  const h = new History(() => 0);
  h.add("fill", { symbol: "ethbtc", order_id: "1", amount: "0.001" });
  h.add("fill", { symbol: "ethbtc", order_id: "2", amount: "0.001" });
  const result = compareControl(h.entries, 2, { ethbtc: 1, btcusd: 1 });
  expect(result).toMatchObject({
    pass: false,
    certainty: "suspected",
    evidence: [1, 2],
  });
  expect(compareControl(h.entries, 2).pass).toBe(true);
});
