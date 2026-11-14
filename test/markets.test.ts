import { afterEach, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { Exchange } from "../src/exchange/server.js";
import { MARKETS } from "../src/exchange/markets.js";
import { scenarioSchema } from "../src/scenario.js";
import { GeminiClient } from "../bots/shared/client.js";
import { units } from "../bots/shared/money.js";
import { run } from "../src/runner/index.js";
import { FreqtradeAdapter } from "../adapters/freqtrade/index.js";
import { HummingbotAdapter } from "../adapters/hummingbot/index.js";

const symbols = Object.keys(MARKETS);
const scenario = (extra: Record<string, unknown> = {}) =>
  scenarioSchema.parse({
    name: "multi-market",
    markets: symbols.map((symbol) => ({ symbol })),
    workload: { intents: 8, amount: "0.001" },
    settle_ms: 0,
    timeout_ms: 250,
    ...extra,
  });
const exchanges: Exchange[] = [];
afterEach(async () => {
  for (const exchange of exchanges.splice(0)) await exchange.stop();
});
async function setup() {
  const exchange = new Exchange(scenario());
  exchanges.push(exchange);
  const env = await exchange.start();
  return { exchange, env, client: new GeminiClient(env, 1000) };
}
const order = (symbol: string, fields: Record<string, unknown> = {}) => ({
  symbol,
  amount: "0.001",
  price: MARKETS[symbol]!.defaultPrice,
  side: "buy",
  type: "exchange limit",
  options: ["immediate-or-cancel"],
  ...fields,
});
it("serves recorded market rules and separate quotes for all four markets", async () => {
  const { env } = await setup();
  expect(await (await fetch(env.restUrl + "/v1/symbols")).json()).toEqual(
    symbols,
  );
  for (const symbol of symbols) {
    const recorded = JSON.parse(
      await readFile(`test/fixtures/gemini-sandbox/${symbol}.json`, "utf8"),
    );
    const details = await (
      await fetch(`${env.restUrl}/v1/symbols/details/${symbol}`)
    ).json();
    expect(details).toMatchObject(recorded);
    const ticker = await (
      await fetch(`${env.restUrl}/v1/pubticker/${symbol}`)
    ).json();
    expect(units(ticker.last)).toBe(units(MARKETS[symbol]!.defaultPrice));
  }
});
it("shares balances across markets, conserves each asset, and filters trade history", async () => {
  const { exchange, client } = await setup();
  const totals = Object.fromEntries(
    exchange.ledger.assets.map((a) => [
      a,
      exchange.ledger.balances[a]! + exchange.ledger.counterparty[a]!,
    ]),
  );
  const ids = new Set<string>();
  for (const symbol of symbols) {
    const result = (await client.post("/v1/order/new", order(symbol))) as {
      order_id: string;
    };
    ids.add(result.order_id);
    const trades = (await client.post("/v1/mytrades", { symbol })) as {
      symbol: string;
    }[];
    expect(trades).toHaveLength(1);
    expect(trades[0]!.symbol).toBe(symbol);
  }
  expect(ids.size).toBe(4);
  expect(exchange.ledger.position()).toEqual({
    btc: "1.00095000",
    usd: "999936.85000000",
    eth: "10.00200000",
    sol: "100.00100000",
  });
  for (const asset of exchange.ledger.assets) {
    expect(
      exchange.ledger.balances[asset]! + exchange.ledger.counterparty[asset]!,
    ).toBe(totals[asset]);
    expect(exchange.ledger.reserved[asset]).toBe(0n);
  }
});
it("reserves shared quote funds and never matches another market's resting order", async () => {
  const { exchange, client } = await setup();
  exchange.ledger.balances.usd = units("60");
  const resting = (await client.post(
    "/v1/order/new",
    order("btcusd", { price: "59000", options: [] }),
  )) as { order_id: string };
  await expect(client.post("/v1/order/new", order("ethusd"))).rejects.toThrow();
  exchange.market("ethusd")!.book.tick(units("59000"));
  expect(
    exchange.book.status({ order_id: resting.order_id }).executed_amount,
  ).toBe("0.00000000");
  await client.post("/v1/order/cancel", { order_id: resting.order_id });
  expect(exchange.ledger.available("usd")).toBe(units("60"));
  await client.post("/v1/order/new", order("solusd"));
});
it.each(symbols)(
  "enforces price and quantity precision for %s",
  async (symbol) => {
    const { client } = await setup();
    await expect(
      client.post("/v1/order/new", order(symbol, { price: "0.00000001" })),
    ).rejects.toThrow();
    await expect(
      client.post("/v1/order/new", order(symbol, { amount: "0.00000001" })),
    ).rejects.toThrow();
  },
);
it.each(["buy", "sell"])(
  "tracks every asset in a healthy multi-market %s run",
  async (side) => {
    const result = await run(
      scenario({ workload: { intents: 8, side } }),
      "careful",
    );
    expect(result.result.intent_errors).toEqual([]);
    expect(result.result.verdicts.every((v) => v.pass)).toBe(true);
    expect(
      new Set(
        result.history
          .filter((e) => e.event === "fill")
          .map((e) => e.data.symbol),
      ),
    ).toEqual(new Set(symbols));
  },
);
it("reconciles lost replies across markets while exposing naive duplicate trades", async () => {
  const s = scenario({
    faults: [{ type: "lost_ack", every: 2, limit: 4 }],
    timeout_ms: 40,
  });
  const careful = await run(s, "careful");
  expect(careful.result.intent_errors).toEqual([]);
  expect(careful.result.verdicts.every((v) => v.pass)).toBe(true);
  const naive = await run(s, "naive");
  expect(naive.result.verdicts.map((v) => v.pass)).toEqual([
    false,
    false,
    true,
  ]);
});
it("keeps fresh markets trading while one market's prices are frozen", async () => {
  const s = scenario({
    faults: [
      {
        type: "frozen_prices",
        symbol: "ethusd",
        after_intent: 1,
        for_ticks: 100,
      },
    ],
    stale_ms: 100,
  });
  const careful = await run(s, "careful");
  expect(careful.result.verdicts.every((v) => v.pass)).toBe(true);
  expect(careful.result.intent_errors.map((e) => e.id)).toEqual([
    "i-0002",
    "i-0006",
  ]);
  expect(careful.history.filter((e) => e.event === "fill")).toHaveLength(6);
  const naive = await run(s, "naive");
  const stale = naive.result.verdicts.find((v) => v.rule === "stale_prices")!;
  expect(stale.pass).toBe(false);
  for (const seq of stale.evidence) {
    const request = naive.history.find((e) => e.seq === seq)!;
    expect((request.data.payload as { symbol: string }).symbol).toBe("ethusd");
  }
});
it("rejects ambiguous markets, invalid workloads and sub-tick liquidity", () => {
  for (const extra of [
    { market: { symbol: "btcusd" } },
    { markets: [{ symbol: "ethusd" }, { symbol: "ethusd" }] },
    { markets: [{ symbol: "ethusd", liquidity: "0.00000001" }] },
    { markets: [{ symbol: "ethusd" }], workload: { symbols: ["btcusd"] } },
    { balances: { doge: "1" } },
    {
      faults: [
        { type: "silent_disconnect", symbol: "ethusd", after_intent: 1 },
      ],
    },
  ])
    expect(() => scenario(extra)).toThrow();
  expect(
    scenarioSchema.parse({ name: "legacy", market: { symbol: "btcusd" } })
      .markets[0]!.symbol,
  ).toBe("btcusd");
});
it("rejects unknown markets before launching external processes", async () => {
  const { env } = await setup();
  for (const adapter of [new FreqtradeAdapter(), new HummingbotAdapter()])
    await expect(
      adapter.start({ ...env, symbols: ["unknown"] }),
    ).rejects.toThrow("Unsupported adapter market");
});

it("isolates session nonces while preserving replay rejection and shared balances", async () => {
  const { env } = await setup();
  const usd = { ...env, ...env.sessions.usd! };
  const btc = { ...env, ...env.sessions.btc! };
  const first = new GeminiClient(usd, 1000);
  const second = new GeminiClient(btc, 1000);
  expect(await first.post("/v1/balances")).toEqual(
    await second.post("/v1/balances"),
  );
  await expect(
    new GeminiClient(usd, 1000).post("/v1/balances"),
  ).rejects.toThrow("InvalidNonce");
  await expect(
    new GeminiClient({ ...env, apiKey: env.apiKey + "-unknown" }, 1000).post(
      "/v1/balances",
    ),
  ).rejects.toThrow("InvalidSignature");
  await first.post("/v1/order/new", order("ethbtc"));
  const balances = (await second.post("/v1/balances")) as {
    currency: string;
    amount: string;
  }[];
  expect(balances.find((b) => b.currency === "BTC")!.amount).toBe("0.99995000");
});
