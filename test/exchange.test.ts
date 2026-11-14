import { afterEach, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { Exchange, credentials } from "../src/exchange/server.js";
import { scenarioSchema } from "../src/scenario.js";
import { GeminiClient } from "../bots/shared/client.js";
const active: Exchange[] = [];
afterEach(async () => {
  for (const e of active.splice(0)) await e.stop();
});
async function setup() {
  const e = new Exchange(scenarioSchema.parse({ name: "api" }));
  active.push(e);
  const env = await e.start();
  return { e, env, client: new GeminiClient(env, 500) };
}
it("serves the supported public and private endpoint shapes", async () => {
  const { env, client } = await setup();
  expect(await (await fetch(env.restUrl + "/v1/symbols")).json()).toEqual([
    "btcusd",
  ]);
  const details = await (
    await fetch(env.restUrl + "/v1/symbols/details/btcusd")
  ).json();
  expect(details.min_order_size).toBe("0.00001");
  expect(await client.post("/v1/heartbeat")).toEqual({ result: "ok" });
  expect(await client.post("/v1/orders")).toEqual([]);
  const order = await client.order({
    client_order_id: "i-1",
    symbol: "btcusd",
    side: "buy",
    amount: "0.001",
    price: "60000",
    type: "exchange limit",
    options: ["immediate-or-cancel"],
  });
  expect(order.executed_amount).toBe("0.00100000");
  expect((await client.status("i-1")).order_id).toBe(order.order_id);
  // As on the sandbox: an array by client order ID, 404 for unknown orders,
  // and 17-digit order IDs.
  expect(
    await client.post("/v1/order/status", { client_order_id: "i-1" }),
  ).toEqual([expect.objectContaining({ order_id: order.order_id })]);
  expect(order.order_id).toMatch(/^\d{17}$/);
  await expect(
    client.post("/v1/order/status", { client_order_id: "missing" }),
  ).rejects.toThrow("404: OrderNotFound");
  expect(
    await client.post("/v1/order/cancel", { order_id: order.order_id }),
  ).toMatchObject({ is_live: false, is_cancelled: false });
  expect(await client.post("/v1/mytrades", { symbol: "btcusd" })).toHaveLength(
    1,
  );
  expect(await client.post("/v1/balances")).toHaveLength(2);
  await expect(
    client.post("/v1/order/status", {
      order_id: order.order_id,
      client_order_id: "i-1",
    }),
  ).rejects.toThrow("InvalidOrderLookup");
  await expect(client.post("/v1/unsupported")).rejects.toThrow(
    "EndpointNotFound",
  );
});
it("rejects signature errors, stale nonces, mismatched paths and bodies", async () => {
  const { env } = await setup();
  async function send(
    nonce: string,
    path = "/v1/heartbeat",
    signatureValid = true,
    body?: string,
  ) {
    const payload = Buffer.from(
      JSON.stringify({ request: path, nonce }),
    ).toString("base64");
    return fetch(env.restUrl + "/v1/heartbeat", {
      method: "POST",
      headers: {
        "X-GEMINI-APIKEY": credentials.apiKey,
        "X-GEMINI-PAYLOAD": payload,
        "X-GEMINI-SIGNATURE": signatureValid
          ? createHmac("sha384", credentials.apiSecret)
              .update(payload)
              .digest("hex")
          : "bad",
      },
      body,
    });
  }
  expect((await send("1")).status).toBe(200);
  expect((await send("1")).status).toBe(400);
  expect((await send("2", "/v1/balances")).status).toBe(400);
  expect((await send("3", "/v1/heartbeat", false)).status).toBe(400);
  // A body may repeat signed fields, as CCXT does, but never add or change one.
  expect((await send("4", "/v1/heartbeat", true, "{}")).status).toBe(200);
  expect(
    (await send("5", "/v1/heartbeat", true, '{"request":"/v1/heartbeat"}'))
      .status,
  ).toBe(200);
  expect(
    (await send("6", "/v1/heartbeat", true, '{"amount":"1"}')).status,
  ).toBe(400);
  expect((await send("7", "/v1/heartbeat", true, "not json")).status).toBe(400);
  expect((await send("8", "/v1/heartbeat", true, "[]")).status).toBe(400);
});
