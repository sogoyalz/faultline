import { afterEach, expect, it } from "vitest";
import { gemini, pro } from "ccxt";
import { Exchange } from "../src/exchange/server.js";
import { scenarioSchema } from "../src/scenario.js";
import { readFile } from "node:fs/promises";
const exchanges: Exchange[] = [];
const clients: gemini[] = [];
const streaming: InstanceType<typeof pro.gemini>[] = [];
afterEach(async () => {
  for (const client of streaming.splice(0)) await client.close();
  for (const client of clients.splice(0)) await client.close();
  for (const exchange of exchanges.splice(0)) await exchange.stop();
});
async function setup(
  faults: unknown[] = [],
  price_step = "0.00",
  symbols?: string[],
) {
  const exchange = new Exchange(
    scenarioSchema.parse({
      name: "ccxt-contract",
      faults,
      settle_ms: 0,
      ...(symbols
        ? { markets: symbols.map((symbol) => ({ symbol })) }
        : { market: { price_step } }),
    }),
  );
  exchanges.push(exchange);
  const env = await exchange.start();
  const client = new gemini({
    apiKey: env.apiKey,
    secret: env.apiSecret,
    enableRateLimit: false,
    timeout: 500,
    options: { fetchMarketsFromAPI: { fetchDetailsForAllSymbols: true } },
  });
  clients.push(client);
  client.urls.api = {
    public: env.restUrl,
    private: env.restUrl,
    web: env.restUrl,
  };
  // Block every destination except this test's exchange, including redirects.
  client.fetchImplementation = (url: string, init?: RequestInit) => {
    if (new URL(String(url)).origin !== env.restUrl)
      throw new Error("External request blocked");
    return fetch(url, { ...init, redirect: "error" });
  };
  let nonce = 1000;
  client.nonce = () => ++nonce;
  client.has.fetchCurrencies = false;
  // Current sandbox spot metadata includes contract_price_currency. This
  // version of CCXT interprets that field as a derivative settlement currency.
  const parseMarket = client.parseMarket.bind(client);
  client.parseMarket = (response: Record<string, unknown>) => {
    if (response.product_type === "spot") {
      const { contract_price_currency: ignored, ...spot } = response;
      void ignored;
      return parseMarket(spot);
    }
    return parseMarket(response);
  };
  await client.loadMarkets();
  return { exchange, client, env };
}
it("loads real public symbol fields through the independent Gemini client", async () => {
  const { client, env } = await setup();
  const recorded = JSON.parse(
    await readFile("test/fixtures/gemini-sandbox/btcusd.json", "utf8"),
  );
  const simulated = await (
    await fetch(env.restUrl + "/v1/symbols/details/btcusd")
  ).json();
  for (const key of Object.keys(recorded))
    expect(simulated[key], key).toEqual(recorded[key]);
  expect(client.market("BTC/USD").spot).toBe(true);
});
it("executes the full order lifecycle using CCXT signing and response parsing", async () => {
  const { client } = await setup();
  const balances = await client.fetchBalance();
  expect(balances.BTC?.total).toBe(1);
  const resting = await client.createOrder(
    "BTC/USD",
    "limit",
    "buy",
    0.001,
    59000,
    { clientOrderId: "resting" },
  );
  expect(resting.status).toBe("open");
  expect(await client.fetchOpenOrders("BTC/USD")).toHaveLength(1);
  expect((await client.cancelOrder(resting.id!, "BTC/USD")).status).toBe(
    "canceled",
  );
  const filled = await client.createOrder(
    "BTC/USD",
    "limit",
    "buy",
    0.00001,
    60000,
    { clientOrderId: "filled", timeInForce: "IOC" },
  );
  expect(filled.status).toBe("closed");
  expect(filled.filled).toBe(0.00001);
  expect((await client.fetchOrder(filled.id!, "BTC/USD")).clientOrderId).toBe(
    "filled",
  );
  expect(await client.fetchMyTrades("BTC/USD")).toHaveLength(1);
  expect((await client.fetchBalance()).BTC?.total).toBe(1.00001);
});
it("recovers an accepted order after a lost reply through client-ID lookup", async () => {
  const { client, exchange } = await setup([
    { type: "lost_ack", every: 1, limit: 1 },
  ]);
  await expect(
    client.createOrder("BTC/USD", "limit", "buy", 0.001, 60000, {
      clientOrderId: "uncertain",
      timeInForce: "IOC",
    }),
  ).rejects.toThrow();
  const recovered = await client.privatePostV1OrderStatus({
    client_order_id: "uncertain",
  });
  // The sandbox returns an array when looking up by client order ID.
  expect(recovered[0].executed_amount).toBe("0.00100000");
  expect(exchange.book.orders.size).toBe(1);
});

it("reads tickers, depth, candles, and public trades through CCXT", async () => {
  const { client, exchange } = await setup();
  for (let i = 0; i < 3; i++) exchange.tick();
  const ticker = await client.fetchTicker("BTC/USD");
  expect(ticker.last).toBe(60000);
  expect(ticker.bid).toBe(60000);
  const book = await client.fetchOrderBook("BTC/USD");
  expect(book.asks[0]).toEqual([60000, 1]);
  const candles = await client.fetchOHLCV("BTC/USD", "1m", undefined, 5);
  expect(candles).toHaveLength(5);
  expect(candles.at(-1)![0]).toBeGreaterThan(candles[0]![0]!);
  expect(candles.at(-1)![4]).toBe(60000);
  expect(await client.fetchTrades("BTC/USD", undefined, 2)).toHaveLength(2);
});
it("streams order book, trades, candles, and private orders through CCXT Pro", async () => {
  const { exchange, env } = await setup([], "1.00");
  const client = new pro.gemini({
    apiKey: env.apiKey,
    secret: env.apiSecret,
    enableRateLimit: false,
    timeout: 1000,
  });
  streaming.push(client);
  client.urls.api = {
    public: env.restUrl,
    private: env.restUrl,
    web: env.restUrl,
    webExchange: env.restUrl,
    ws: env.restUrl.replace("http", "ws"),
  };
  client.fetchImplementation = (url: string, init?: RequestInit) => {
    if (new URL(String(url)).origin !== env.restUrl)
      throw new Error("External request blocked");
    return fetch(url, { ...init, redirect: "error" });
  };
  // CCXT requires an explicit HTTP agent for unencrypted local ws:// URLs.
  await client.loadHttpProxyAgent();
  await client.loadMarkets();
  const ticks = setInterval(() => exchange.tick(), 20);
  try {
    const book = await client.watchOrderBook("BTC/USD");
    expect(book.bids[0]?.[1]).toBe(1);
    const trades = await client.watchTrades("BTC/USD");
    expect(trades.length).toBeGreaterThan(0);
    const candles = await client.watchOHLCV("BTC/USD", "1m");
    expect(Number(candles.at(-1)?.[0]) % 60000).toBe(0);
    const pending = client.watchOrders("BTC/USD");
    await new Promise((r) => setTimeout(r, 50));
    const price = Number(exchange.book.price) / 1e8 + 100;
    await client.createOrder("BTC/USD", "limit", "buy", 0.001, price, {
      clientOrderId: "streamed",
      timeInForce: "IOC",
    });
    const orders = await pending;
    expect(orders[0]).toMatchObject({ clientOrderId: "streamed" });
  } finally {
    clearInterval(ticks);
  }
});

it("loads and trades all markets through the independent REST client", async () => {
  const { client } = await setup([], "0", [
    "btcusd",
    "ethusd",
    "solusd",
    "ethbtc",
  ]);
  for (const [symbol, price] of [
    ["BTC/USD", 60000],
    ["ETH/USD", 3000],
    ["SOL/USD", 150],
    ["ETH/BTC", 0.05],
  ] as const) {
    expect(client.market(symbol).spot).toBe(true);
    const result = await client.createOrder(
      symbol,
      "limit",
      "buy",
      0.001,
      price,
      { timeInForce: "IOC" },
    );
    expect(result.symbol).toBe(symbol);
    expect(result.filled).toBe(0.001);
    const trades = await client.fetchMyTrades(symbol);
    expect(trades).toHaveLength(1);
    expect(trades[0]!.symbol).toBe(symbol);
  }
  const balances = await client.fetchBalance();
  expect(balances.BTC?.total).toBe(1.00095);
  expect(balances.ETH?.total).toBe(10.002);
});
