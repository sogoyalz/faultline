import { afterEach, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import WebSocket from "ws";
import { Exchange, credentials } from "../src/exchange/server.js";
import { scenarioSchema } from "../src/scenario.js";
import { stalePrices } from "../src/checkers/index.js";
import { parseExact } from "../src/exchange/json.js";

const exchanges: Exchange[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  for (const e of exchanges.splice(0)) await e.stop();
});
async function setup(faults: unknown[] = [], price_step = "0.00") {
  const exchange = new Exchange(
    scenarioSchema.parse({ name: "fast", faults, market: { price_step } }),
  );
  exchanges.push(exchange);
  const env = await exchange.start();
  return { exchange, env, base: env.restUrl.replace("http", "ws") };
}
function login(nonce = String(Math.floor(Date.now() / 1000)), secret?: string) {
  const payload = Buffer.from(nonce).toString("base64");
  return {
    "X-GEMINI-APIKEY": credentials.apiKey,
    "X-GEMINI-NONCE": nonce,
    "X-GEMINI-PAYLOAD": payload,
    "X-GEMINI-SIGNATURE": createHmac("sha384", secret ?? credentials.apiSecret)
      .update(payload)
      .digest("hex"),
  };
}
type Message = Record<string, unknown>;
interface Feed {
  socket: WebSocket;
  messages: Message[];
  raw: string[];
  request(method: string, params?: unknown): Promise<Message>;
  until(predicate: (m: Message[]) => boolean): Promise<void>;
}
let requestId = 0;
async function connect(
  url: string,
  headers: Record<string, string> = {},
): Promise<Feed> {
  const socket = new WebSocket(url, { headers });
  sockets.push(socket);
  const messages: Message[] = [];
  const raw: string[] = [];
  socket.on("message", (data) => {
    raw.push(data.toString());
    // Order IDs exceed exact JavaScript numbers, as on Gemini.
    messages.push(parseExact(data.toString()) as Message);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  const until = async (predicate: (m: Message[]) => boolean) => {
    for (let i = 0; i < 200 && !predicate(messages); i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(predicate(messages)).toBe(true);
  };
  return {
    socket,
    messages,
    raw,
    until,
    async request(method, params) {
      const id = String(++requestId);
      socket.send(JSON.stringify({ id, method, params }));
      await until((m) => m.some((x) => x.id === id));
      return messages.find((x) => x.id === id)!;
    },
  };
}
const updates = (messages: Message[]) =>
  messages.filter((m) => m.e === "orderUpdate");

it("streams depth snapshots, chained updates, and trades with nanosecond times", async () => {
  const { exchange, base } = await setup([], "1.00");
  const feed = await connect(base + "/?snapshot=-1");
  expect(
    await feed.request("subscribe", ["btcusd@trade", "btcusd@depth"]),
  ).toEqual(expect.objectContaining({ status: 200 }));
  await feed.until((m) => m.some((x) => x.e === "depthUpdate"));
  expect(feed.messages.find((x) => x.e === "depthUpdate")).toMatchObject({
    s: "btcusd",
    U: 0,
    u: 0,
    b: [["60000.00000000", "1.00000000"]],
    a: [["60000.00000000", "1.00000000"]],
  });
  exchange.tick();
  exchange.tick();
  await feed.until((m) => m.filter((x) => x.e === "depthUpdate").length === 3);
  const depth = feed.messages.filter((x) => x.e === "depthUpdate");
  expect(depth.map((d) => [d.U, d.u])).toEqual([
    [0, 0],
    [0, 1],
    [1, 2],
  ]);
  expect((depth[1]!.b as string[][])[0]).toEqual([
    "60000.00000000",
    "0.00000000",
  ]);
  const trade = feed.messages.find((x) => "t" in x && x.s === "btcusd")!;
  expect(trade).toMatchObject({ t: 1, q: "0.00100000", m: false });
  // Event times are exact nanosecond integers.
  expect(feed.raw.find((r) => r.includes('"t":1'))).toMatch(/"E":\d{19},/);
  expect(await feed.request("subscribe", ["btcusd@depth5"])).toMatchObject({
    status: 400,
    error: { code: -1013 },
  });
  expect(await feed.request("order.place", {})).toMatchObject({
    status: 401,
    error: { code: -1002 },
  });
  expect(await feed.request("subscribe", ["orders@account"])).toMatchObject({
    status: 401,
  });
});

it("rejects handshakes with a wrong signature or a nonce outside 30 seconds", async () => {
  const { base } = await setup();
  await expect(connect(base + "/", login(undefined, "wrong"))).rejects.toThrow(
    "401",
  );
  const old = String(Math.floor(Date.now() / 1000) - 120);
  await expect(connect(base + "/", login(old))).rejects.toThrow("401");
});

it("places and cancels orders, publishing order and balance updates", async () => {
  const { exchange, base } = await setup();
  const feed = await connect(base + "/", login());
  await feed.request("subscribe", ["orders@account", "balances@account"]);
  const place = (clientOrderId: string, price: string, timeInForce = "GTC") =>
    feed.request("order.place", {
      symbol: "BTCUSD",
      side: "BUY",
      type: "LIMIT",
      timeInForce,
      price,
      quantity: "0.001",
      clientOrderId,
    });
  expect(await place("take", "60000")).toEqual(
    expect.objectContaining({ status: 200 }),
  );
  await feed.until((m) => updates(m).length === 2);
  expect(updates(feed.messages).map((u) => u.X)).toEqual(["NEW", "FILLED"]);
  expect(updates(feed.messages)[1]).toMatchObject({
    c: "take",
    i: "73000000000000001",
    h: expect.any(String),
    S: "BUY",
    Z: "0.00100000",
    L: "60000.00000000",
    t: 1,
    n: "0",
  });
  expect(
    feed.messages.find((m) => m.e === "balanceUpdate" && m !== undefined),
  ).toBeDefined();
  await place("rest", "59000");
  await feed.until((m) => updates(m).length === 4);
  expect(updates(feed.messages)[3]).toMatchObject({ X: "OPEN", c: "rest" });
  expect(
    await feed.request("order.cancel", { orderId: "73000000000000002" }),
  ).toMatchObject({
    status: 200,
    result: { orderId: "73000000000000002", status: "CANCELED" },
  });
  await feed.until((m) => updates(m).length === 5);
  expect(updates(feed.messages)[4]).toMatchObject({
    X: "CANCELED",
    Z: "0.00000000",
  });
  // The sandbox answers 200 again for an already cancelled order.
  expect(
    await feed.request("order.cancel", { orderId: "73000000000000002" }),
  ).toMatchObject({ status: 200 });
  // A number beyond exact JavaScript range still finds the order.
  feed.socket.send(
    '{"id":"exact","method":"order.cancel","params":{"orderId":73000000000000002}}',
  );
  await feed.until((m) => m.some((x) => x.id === "exact"));
  expect(feed.messages.find((x) => x.id === "exact")).toMatchObject({
    status: 200,
  });
  expect(
    await feed.request("order.cancel", { orderId: "73000000000000099" }),
  ).toMatchObject({ status: 400, error: { code: -1013 } });
  expect(await place("bad", "60000.001")).toMatchObject({
    status: 400,
    error: { code: -2010 },
  });
  expect(await place("maker", "59000", "MOC")).toMatchObject({ status: 400 });
  expect(exchange.ledger.position().btc).toBe("1.00100000");
});

it("applies order faults to websocket order entry and checks its prices", async () => {
  const { exchange, base } = await setup([
    { type: "lost_ack", every: 1, limit: 1, index: 0 },
    { type: "error_after_accept", every: 2, limit: 1, index: 1 },
    { type: "rate_limit", every: 3, limit: 1, index: 2 },
  ]);
  const feed = await connect(base + "/", login());
  await feed.request("subscribe", ["orders@account"]);
  const send = (clientOrderId: string) => {
    const id = String(++requestId);
    feed.socket.send(
      JSON.stringify({
        id,
        method: "order.place",
        params: {
          symbol: "btcusd",
          side: "BUY",
          type: "LIMIT",
          price: "60000",
          quantity: "0.001",
          clientOrderId,
        },
      }),
    );
    return id;
  };
  const lost = send("lost");
  await feed.until((m) => updates(m).length === 2);
  await new Promise((r) => setTimeout(r, 30));
  // The order executed and its events arrived, but the reply never did.
  expect(feed.messages.some((m) => m.id === lost)).toBe(false);
  const errored = send("errored");
  await feed.until((m) => m.some((x) => x.id === errored));
  expect(feed.messages.find((m) => m.id === errored)).toMatchObject({
    status: 500,
    error: { code: -1000 },
  });
  const limited = send("limited");
  await feed.until((m) => m.some((x) => x.id === limited));
  expect(feed.messages.find((m) => m.id === limited)).toMatchObject({
    status: 429,
  });
  expect(exchange.book.orders.size).toBe(2);
  // No price was ever delivered to this client, so its orders were stale.
  expect(stalePrices(exchange.history.entries, 10000)).toMatchObject({
    pass: false,
    evidence: [expect.any(Number), expect.any(Number), expect.any(Number)],
  });
});

it("accepts fractional and numeric REST nonces and lists all symbol details", async () => {
  const { env } = await setup();
  const post = (nonce: unknown) => {
    const payload = Buffer.from(
      JSON.stringify({ request: "/v1/heartbeat", nonce }),
    ).toString("base64");
    return fetch(env.restUrl + "/v1/heartbeat", {
      method: "POST",
      headers: {
        "X-GEMINI-APIKEY": credentials.apiKey,
        "X-GEMINI-PAYLOAD": payload,
        "X-GEMINI-SIGNATURE": createHmac("sha384", credentials.apiSecret)
          .update(payload)
          .digest("hex"),
      },
    });
  };
  expect((await post(1794611019.123456)).status).toBe(200);
  expect((await post("1794611019.123457")).status).toBe(200);
  expect((await post(1794611019.1234)).status).toBe(400);
  expect((await post(1794611020)).status).toBe(200);
  expect((await post("abc")).status).toBe(400);
  const all = await (
    await fetch(env.restUrl + "/v1/symbols/details/all")
  ).json();
  expect(all).toEqual([expect.objectContaining({ symbol: "BTCUSD" })]);
});

it("preserves opaque client strings resembling internal numeric encodings", async () => {
  const { base } = await setup();
  const feed = await connect(base + "/", login());
  await feed.request("subscribe", ["orders@account"]);
  feed.socket.send(
    JSON.stringify({
      id: "__raw:123",
      method: "order.place",
      params: {
        symbol: "BTCUSD",
        side: "BUY",
        type: "LIMIT",
        price: "60000",
        quantity: "0.001",
        clientOrderId: "__raw:456",
      },
    }),
  );
  await feed.until((m) => m.some((x) => x.id === "__raw:123"));
  expect(updates(feed.messages).map((m) => m.c)).toEqual([
    "__raw:456",
    "__raw:456",
  ]);
  expect(feed.raw.find((r) => r.includes('"transactTime"'))).toMatch(
    /"transactTime":\d{19}/,
  );
});

it("routes multiple public streams and ETH/BTC orders independently", async () => {
  const exchange = new Exchange(
    scenarioSchema.parse({
      name: "multi-stream",
      markets: [{ symbol: "ethusd" }, { symbol: "ethbtc" }],
    }),
  );
  exchanges.push(exchange);
  const env = await exchange.start();
  const feed = await connect(
    env.restUrl.replace("http", "ws") + "/?snapshot=-1",
    login(),
  );
  await feed.request("subscribe", [
    "ethusd@depth",
    "ethbtc@depth",
    "orders@account",
  ]);
  await feed.until((m) => m.filter((x) => x.e === "depthUpdate").length === 2);
  expect(
    feed.messages.filter((x) => x.e === "depthUpdate").map((x) => [x.s, x.b]),
  ).toEqual([
    ["ethusd", [["3000.00000000", "1.00000000"]]],
    ["ethbtc", [["0.05000000", "1.00000000"]]],
  ]);
  exchange.tick();
  await feed.until((m) => m.filter((x) => x.e === "depthUpdate").length === 4);
  expect(
    feed.messages.filter((x) => x.e === "depthUpdate").map((x) => x.u),
  ).toEqual([0, 0, 1, 1]);
  const placed = await feed.request("order.place", {
    symbol: "ETHBTC",
    side: "BUY",
    type: "LIMIT",
    quantity: "0.001",
    price: "0.050000",
    timeInForce: "IOC",
    clientOrderId: "cross",
  });
  expect(placed.status).toBe(200);
  await feed.until((m) =>
    m.some((x) => x.e === "orderUpdate" && x.X === "FILLED"),
  );
  expect(updates(feed.messages).every((x) => x.s === "ethbtc")).toBe(true);
  expect(exchange.ledger.position()).toMatchObject({
    eth: "10.00100000",
    btc: "0.99995000",
    usd: "1000000.00000000",
  });
});
