import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  CarefulBot,
  NaiveBot,
  UncertainOrderError,
  type BotAdapter,
} from "../adapters/index.js";
import type { Order } from "../bots/shared/client.js";
import { safeUrl } from "../bots/shared/client.js";
import { decimal, units } from "../bots/shared/money.js";

type Fault = "none" | "lost" | "error" | "late" | "rate";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function exchange(fault: Fault = "none", hidden = 0, fill = "0.001") {
  const orders: Order[] = [];
  let nonce = 0n;
  let requests = 0;
  const server = createServer(async (req, res) => {
    const payload = String(req.headers["x-gemini-payload"]);
    const signature = createHmac("sha384", "fake-secret")
      .update(payload)
      .digest("hex");
    const body = JSON.parse(
      Buffer.from(payload, "base64").toString(),
    ) as Record<string, string>;
    const reply = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (
      req.headers["x-gemini-apikey"] !== "fake-key" ||
      signature !== req.headers["x-gemini-signature"] ||
      body.request !== req.url ||
      BigInt(body.nonce!) <= nonce
    ) {
      reply(400, { reason: "InvalidSignatureOrNonce" });
      return;
    }
    nonce = BigInt(body.nonce!);
    if (req.url === "/v1/balances") {
      reply(200, [
        { currency: "BTC", amount: "0" },
        { currency: "USD", amount: "10000" },
      ]);
      return;
    }
    if (req.url === "/v1/order/new") {
      requests++;
      if (fault === "rate" && requests === 1) {
        reply(429, { reason: "RateLimit" });
        return;
      }
      const order: Order = {
        order_id: String(orders.length + 1),
        client_order_id: body.client_order_id!,
        symbol: "btcusd",
        side: body.side as "buy" | "sell",
        executed_amount: fill,
        avg_execution_price: "60000",
        is_live: false,
      };
      orders.push(order);
      if (requests === 1) {
        if (fault === "lost") {
          req.socket.destroy();
          return;
        }
        if (fault === "error") {
          reply(503, { reason: "Maintenance" });
          return;
        }
        if (fault === "late") {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      reply(200, order);
      return;
    }
    if (req.url === "/v1/order/status") {
      const order = orders.find(
        (o) => o.client_order_id === body.client_order_id,
      );
      if (hidden-- > 0 || !order) reply(404, { reason: "OrderNotFound" });
      else reply(200, order);
      return;
    }
    reply(404, { reason: "EndpointNotFound" });
  });
  const ws = new WebSocketServer({ server });
  ws.on("connection", (socket) =>
    socket.send(
      JSON.stringify({
        type: "update",
        events: [{ type: "trade", price: "60000" }],
      }),
    ),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    orders,
    ws,
    requests: () => requests,
    env: {
      restUrl: `http://127.0.0.1:${address.port}`,
      wsUrl: `ws://127.0.0.1:${address.port}/v1/marketdata/btcusd`,
      apiKey: "fake-key",
      apiSecret: "fake-secret",
    },
  };
}
async function start(
  bot: BotAdapter,
  ex: Awaited<ReturnType<typeof exchange>>,
) {
  cleanup.push(() => bot.stop());
  await bot.start(ex.env);
  await new Promise((resolve) => setTimeout(resolve, 10));
}
const intent = { id: "i-001", side: "buy" as const, amount: "0.001" };
const options = { timeoutMs: 50, retryMs: 1, attempts: 3 };

describe("sample bots over real HTTP and WebSocket connections", () => {
  it.each([NaiveBot, CarefulBot])(
    "%s trades normally with exact position accounting",
    async (Bot) => {
      const ex = await exchange();
      const bot = new Bot(options);
      await start(bot, ex);
      await bot.placeIntent(intent);
      expect(ex.orders).toHaveLength(1);
      expect(await bot.position()).toEqual({
        btc: "0.00100000",
        usd: "9940.00000000",
      });
    },
  );
  it.each(["lost", "error", "late"] as const)(
    "naive bot duplicates after %s acknowledgement",
    async (fault) => {
      const ex = await exchange(fault);
      const bot = new NaiveBot(options);
      await start(bot, ex);
      await bot.placeIntent(intent);
      expect(ex.orders).toHaveLength(2);
      expect(ex.orders[0]!.client_order_id).not.toBe(
        ex.orders[1]!.client_order_id,
      );
      expect((await bot.position()).btc).toBe("0.00100000");
    },
  );
  it.each(["lost", "error", "late"] as const)(
    "careful bot reconciles %s acknowledgement without resubmission",
    async (fault) => {
      const ex = await exchange(fault, 1);
      const bot = new CarefulBot(options);
      await start(bot, ex);
      await bot.placeIntent(intent);
      await bot.placeIntent(intent);
      expect(ex.orders).toHaveLength(1);
      expect((await bot.position()).btc).toBe("0.00100000");
    },
  );
  it("keeps unresolved intents blocked even when the caller retries", async () => {
    const ex = await exchange("lost", 100);
    const bot = new CarefulBot(options);
    await start(bot, ex);
    await expect(bot.placeIntent(intent)).rejects.toBeInstanceOf(
      UncertainOrderError,
    );
    await expect(bot.placeIntent(intent)).rejects.toBeInstanceOf(
      UncertainOrderError,
    );
    expect(ex.requests()).toBe(1);
  });
  it("allows a rejected rate-limited intent to be retried", async () => {
    const ex = await exchange("rate");
    const bot = new CarefulBot(options);
    await start(bot, ex);
    await expect(bot.placeIntent(intent)).rejects.toThrow("429");
    await bot.placeIntent(intent);
    expect(ex.orders).toHaveLength(1);
  });
  it("accounts for partial fills and serializes concurrent duplicate intents", async () => {
    const ex = await exchange("lost", 0, "0.0004");
    const bot = new CarefulBot(options);
    await start(bot, ex);
    await Promise.all([bot.placeIntent(intent), bot.placeIntent(intent)]);
    expect(ex.orders).toHaveLength(1);
    expect(await bot.position()).toEqual({
      btc: "0.00040000",
      usd: "9976.00000000",
    });
    await expect(
      bot.placeIntent({ ...intent, amount: "0.002" }),
    ).rejects.toThrow("different fields");
  });
  it("distinguishes two genuine same-sized intents", async () => {
    const ex = await exchange();
    const bot = new CarefulBot(options);
    await start(bot, ex);
    await Promise.all([
      bot.placeIntent(intent),
      bot.placeIntent({ ...intent, id: "i-002" }),
    ]);
    expect(ex.orders).toHaveLength(2);
    expect((await bot.position()).btc).toBe("0.00200000");
  });
  it.each([NaiveBot, CarefulBot])(
    "%s handles frozen prices according to its policy",
    async (Bot) => {
      let now = 0;
      const ex = await exchange();
      const bot = new Bot({ ...options, now: () => now, staleMs: 10 });
      await start(bot, ex);
      now = 11;
      for (const socket of ex.ws.clients)
        socket.send(JSON.stringify({ type: "heartbeat" }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (Bot === CarefulBot) {
        await expect(bot.placeIntent(intent)).rejects.toThrow("stale");
        expect(ex.orders).toHaveLength(0);
      } else {
        await bot.placeIntent(intent);
        expect(ex.orders).toHaveLength(1);
      }
    },
  );
  it("stops on disconnected streams and after shutdown", async () => {
    const ex = await exchange();
    const bot = new CarefulBot(options);
    await start(bot, ex);
    for (const socket of ex.ws.clients) socket.terminate();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(bot.placeIntent(intent)).rejects.toThrow("disconnected");
    await bot.stop();
    await expect(bot.placeIntent(intent)).rejects.toThrow("stopped");
  });
});
it("rejects real Gemini hosts and unsafe protocols", () => {
  for (const url of [
    "https://api.gemini.com",
    "https://api.sandbox.gemini.com",
    "http://GEMINI.COM",
    "https://api.gemini%2ecom",
    "https://%61pi.gemini.com",
    "https://api.gemini.com.",
    "file:///tmp/exchange",
  ])
    expect(() => safeUrl(url, ["http:", "https:"])).toThrow();
});
it("keeps exact decimal precision and rejects malformed amounts", () => {
  expect(decimal(units("123456789.12345678"))).toBe("123456789.12345678");
  for (const amount of ["NaN", "-1", "1e-8", "0.123456789"])
    expect(() => units(amount)).toThrow();
});

it("allows a slow first price without extending the order timeout", async () => {
  const ex = await exchange();
  ex.ws.removeAllListeners("connection");
  ex.ws.on("connection", (socket) => {
    const timer = setTimeout(
      () =>
        socket.send(
          JSON.stringify({
            type: "update",
            events: [{ type: "trade", price: "60000" }],
          }),
        ),
      100,
    );
    socket.once("close", () => clearTimeout(timer));
  });
  const bot = new CarefulBot({
    ...options,
    timeoutMs: 30,
    startupTimeoutMs: 1000,
  });
  await start(bot, ex);
  await bot.placeIntent(intent);
  expect(ex.orders).toHaveLength(1);
});
