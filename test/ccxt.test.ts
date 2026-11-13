import { afterEach, expect, it } from "vitest";
import { gemini } from "ccxt";
import { Exchange } from "../src/exchange/server.js";
import { scenarioSchema } from "../src/scenario.js";
import { readFile } from "node:fs/promises";
const exchanges: Exchange[] = [];
const clients: gemini[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const exchange of exchanges.splice(0)) await exchange.stop();
});
async function setup(faults: unknown[] = []) {
  const exchange = new Exchange(
    scenarioSchema.parse({ name: "ccxt-contract", faults, settle_ms: 0 }),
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
    // CCXT 4.5.92 adds a redundant body. The simulator enforces empty-body
    // private requests; the signed header remains untouched by this adapter.
    return fetch(url, { ...init, body: undefined, redirect: "error" });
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
  expect(recovered.executed_amount).toBe("0.00100000");
  expect(exchange.book.orders.size).toBe(1);
});
