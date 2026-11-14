import { afterEach, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import WebSocket from "ws";
import { Exchange, credentials } from "../src/exchange/server.js";
import { scenarioSchema } from "../src/scenario.js";
import { type BotEnvironment } from "../adapters/types.js";

const exchanges: Exchange[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  for (const e of exchanges.splice(0)) await e.stop();
});
async function setup(faults: unknown[] = [], price_step = "0.00") {
  const exchange = new Exchange(
    scenarioSchema.parse({
      name: "streams",
      faults,
      market: { price_step },
    }),
  );
  exchanges.push(exchange);
  const env = await exchange.start();
  const base = env.restUrl.replace("http", "ws");
  return { exchange, env, base, client: new Client(env, 500) };
}
// Gemini keeps one nonce sequence per key, across REST and websocket logins.
let nonce = 0;
function signed(
  path: string,
  fields: Record<string, unknown> = {},
): Record<string, string> {
  const payload = Buffer.from(
    JSON.stringify({ ...fields, request: path, nonce: String(++nonce) }),
  ).toString("base64");
  return {
    "X-GEMINI-APIKEY": credentials.apiKey,
    "X-GEMINI-PAYLOAD": payload,
    "X-GEMINI-SIGNATURE": createHmac("sha384", credentials.apiSecret)
      .update(payload)
      .digest("hex"),
  };
}
interface Feed {
  socket: WebSocket;
  messages: unknown[];
  until(predicate: (m: unknown[]) => boolean): Promise<void>;
}
async function connect(
  url: string,
  headers: Record<string, string> = {},
): Promise<Feed> {
  const socket = new WebSocket(url, { headers });
  sockets.push(socket);
  const messages: unknown[] = [];
  socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return {
    socket,
    messages,
    async until(predicate) {
      for (let i = 0; i < 200 && !predicate(messages); i++)
        await new Promise((r) => setTimeout(r, 5));
      expect(predicate(messages)).toBe(true);
    },
  };
}
class Client {
  constructor(
    private env: BotEnvironment,
    private timeout: number,
  ) {}
  async post(path: string, fields: Record<string, unknown> = {}) {
    const response = await fetch(this.env.restUrl + path, {
      method: "POST",
      headers: signed(path, fields),
      signal: AbortSignal.timeout(this.timeout),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.reason);
    return body;
  }
  order(fields: Record<string, unknown>) {
    return this.post("/v1/order/new", fields);
  }
}
async function closes(url: string): Promise<void> {
  const socket = new WebSocket(url);
  sockets.push(socket);
  socket.on("error", () => {});
  await new Promise<void>((resolve) => socket.once("close", () => resolve()));
}
const order = (id: string, price: string, ioc = false) => ({
  client_order_id: id,
  symbol: "btcusd",
  side: "buy" as const,
  amount: "0.001",
  price,
  type: "exchange limit" as const,
  options: ioc ? ["immediate-or-cancel"] : [],
});
type OrderEvent = { type: string; order_id: string; socket_sequence: number };
const events = (messages: unknown[]): OrderEvent[] =>
  messages.filter(Array.isArray).flat() as OrderEvent[];

it("serves REST tickers, depth, candles, trades, and price feed at the quoted price", async () => {
  const { exchange, env } = await setup();
  for (let i = 0; i < 3; i++) exchange.tick();
  const get = async (path: string) => {
    const response = await fetch(env.restUrl + path);
    return { status: response.status, body: await response.json() };
  };
  const ticker = (await get("/v1/pubticker/btcusd")).body;
  expect(ticker).toMatchObject({
    bid: "60000.00000000",
    ask: "60000.00000000",
    last: "60000.00000000",
  });
  expect(ticker.volume.BTC).toBe("0.00300000");
  expect((await get("/v2/ticker/btcusd")).body).toMatchObject({
    symbol: "BTCUSD",
    close: "60000.00000000",
  });
  const book = (await get("/v1/book/btcusd")).body;
  expect(book.bids[0]).toMatchObject({ price: "60000.00000000" });
  expect(book.asks[0].amount).toBe("1.00000000");
  const candles = (await get("/v2/candles/btcusd/1m")).body;
  expect(candles).toHaveLength(1000);
  expect(candles[0][0] % 60000).toBe(0);
  expect(candles[0][0]).toBeGreaterThan(candles[1][0]);
  expect(candles[0].slice(1, 5)).toEqual([60000, 60000, 60000, 60000]);
  const trades = (await get("/v1/trades/btcusd?limit_trades=2")).body;
  expect(trades.map((t: { tid: number }) => t.tid)).toEqual([3, 2]);
  expect((await get("/v1/pricefeed")).body[0].pair).toBe("BTCUSD");
  expect((await get("/v1/book/ethusd")).status).toBe(400);
  expect((await get("/v2/candles/btcusd/2m")).status).toBe(400);
  // Every successful market data reply counts as a delivered price.
  expect(
    exchange.history.entries.filter((e) => e.event === "price"),
  ).toHaveLength(5);
});

it("streams private order events with authentication, filters, and initial state", async () => {
  const { exchange, base, client } = await setup();
  await expect(connect(base + "/v1/order/events")).rejects.toThrow("401");
  const feed = await connect(
    base + "/v1/order/events",
    signed("/v1/order/events"),
  );
  await feed.until((m) =>
    m.some((x) => (x as { type?: string }).type === "subscription_ack"),
  );
  const resting = await client.order(order("rest", "59000"));
  await client.post("/v1/order/cancel", { order_id: resting.order_id });
  await client.order(order("take", "60000", true));
  await feed.until((m) => events(m).length >= 7);
  const seen = events(feed.messages);
  expect(seen.map((e) => e.type)).toEqual([
    "accepted",
    "booked",
    "cancelled",
    "closed",
    "accepted",
    "fill",
    "closed",
  ]);
  expect(seen.map((e) => e.socket_sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(seen[5]).toMatchObject({
    fill: { amount: "0.00100000", price: "60000.00000000" },
  });

  await client.order(order("open", "59000"));
  const filtered = await connect(
    base + "/v1/order/events?eventTypeFilter=initial&eventTypeFilter=fill",
    signed("/v1/order/events"),
  );
  await filtered.until((m) => events(m).length === 1);
  expect(events(filtered.messages)[0]).toMatchObject({
    type: "initial",
    client_order_id: "open",
    is_live: true,
  });
  await client.order(order("filtered", "60000", true));
  await filtered.until((m) => events(m).length === 2);
  expect(events(filtered.messages).map((e) => e.type)).toEqual([
    "initial",
    "fill",
  ]);
  void exchange;
});

it("drops order events during the fault while sequence numbers reveal the gap", async () => {
  const { exchange, base, client } = await setup([
    { type: "dropped_order_events", after_intent: 1, for_ticks: 2 },
  ]);
  const feed = await connect(
    base + "/v1/order/events",
    signed("/v1/order/events"),
  );
  exchange.beginIntent(1, "i-1");
  await client.order(order("lost", "60000", true));
  exchange.tick();
  exchange.tick();
  await client.order(order("seen", "60000", true));
  await feed.until((m) => events(m).length === 3);
  const seen = events(feed.messages);
  expect(seen.map((e) => e.socket_sequence)).toEqual([4, 5, 6]);
  expect(
    exchange.history.entries.filter((e) => e.event === "order_event_dropped"),
  ).toHaveLength(3);
  // The ledger is unaffected: both orders executed.
  expect(exchange.ledger.position().btc).toBe("1.00200000");
});

it("streams version 2 order book, trades, and candles, and honors stream faults", async () => {
  const { exchange, base } = await setup(
    [
      { type: "frozen_prices", after_intent: 1, for_ticks: 2 },
      { type: "silent_disconnect", after_intent: 2 },
    ],
    "1.00",
  );
  const feed = await connect(base + "/v2/marketdata");
  feed.socket.send(
    JSON.stringify({
      type: "subscribe",
      subscriptions: [
        { name: "l2", symbols: ["BTCUSD"] },
        { name: "candles_1m", symbols: ["BTCUSD"] },
        { name: "candles_2m", symbols: ["BTCUSD"] },
      ],
    }),
  );
  type Message = { type?: string; reason?: string; changes?: unknown[] };
  const of = (type: string) =>
    (feed.messages as Message[]).filter((m) => m.type === type);
  await feed.until(
    () =>
      of("l2_updates").length === 1 &&
      of("candles_1m_updates").length === 1 &&
      (feed.messages as Message[]).some(
        (m) => m.reason === "InvalidSubscription",
      ),
  );
  expect(of("l2_updates")[0]).toMatchObject({
    changes: [
      ["buy", "60000.00000000", "1.00000000"],
      ["sell", "60000.00000000", "1.00000000"],
    ],
    auction_events: [],
  });
  exchange.tick();
  await feed.until(() => of("trade").length === 1);
  const moved = of("l2_updates")[1]!.changes!;
  expect(moved).toHaveLength(4);
  expect(moved.slice(0, 2)).toEqual([
    ["buy", "60000.00000000", "0"],
    ["sell", "60000.00000000", "0"],
  ]);
  expect(of("candles_1m_updates")[1]!.changes).toHaveLength(1);

  exchange.beginIntent(1, "i-1");
  const before = feed.messages.length;
  exchange.tick();
  await new Promise((r) => setTimeout(r, 30));
  expect(feed.messages.length).toBe(before);

  exchange.beginIntent(2, "i-2");
  await new Promise<void>((resolve) => feed.socket.once("close", resolve));
  await closes(base + "/v2/marketdata");
});

it("closes order event streams on a silent disconnect", async () => {
  const { exchange, base } = await setup([
    { type: "silent_disconnect", after_intent: 1 },
  ]);
  const feed = await connect(
    base + "/v1/order/events",
    signed("/v1/order/events"),
  );
  exchange.beginIntent(1, "i-1");
  await new Promise<void>((resolve) => feed.socket.once("close", resolve));
});
