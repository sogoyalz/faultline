import { Buffer } from "node:buffer";
import process from "node:process";
import console from "node:console";
const { fetch, AbortSignal, setTimeout, clearTimeout } = globalThis;
import { createHmac } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { join } from "node:path";
import WebSocket from "ws";

// This diagnostic cannot target production. By default it is read-only. With
// --orders it places and cancels minimum-size BTC/USD orders on the sandbox.
const origin = "https://api.sandbox.gemini.com";
const wsOrigin = "wss://api.sandbox.gemini.com";
const fastOrigin = "wss://ws.sandbox.gemini.com";
const { values } = parseArgs({
  options: {
    "key-file": { type: "string" },
    "secret-file": { type: "string" },
    out: { type: "string", default: "runs/sandbox-validation" },
    orders: { type: "boolean", default: false },
  },
});
if (!values["key-file"] || !values["secret-file"])
  throw new Error(
    "Provide --key-file and --secret-file containing sandbox credentials",
  );
const key = (await readFile(values["key-file"], "utf8")).trim();
const secret = (await readFile(values["secret-file"], "utf8")).trim();
if (!key || !secret) throw new Error("Sandbox credentials are empty");
await mkdir(values.out); // Never overwrite earlier evidence.
let nonce = BigInt(Date.now()) * 1000n;
const results = [];
// Non-sensitive facts only: statuses, reasons, event types, field names.
const observations = {};
function shape(value) {
  if (value === null) return "null";
  if (Array.isArray(value))
    return {
      array: [...new Set(value.map((item) => JSON.stringify(shape(item))))].map(
        (item) => JSON.parse(item),
      ),
    };
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, field]) => [name, shape(field)]),
    );
  return typeof value;
}
const safeWord = (value) =>
  typeof value === "string" && /^[A-Za-z_]{1,40}$/.test(value)
    ? value
    : undefined;
function signedHeaders(endpoint, fields = {}) {
  const payload = Buffer.from(
    JSON.stringify({ request: endpoint, nonce: String(++nonce), ...fields }),
  ).toString("base64");
  return {
    "X-GEMINI-APIKEY": key,
    "X-GEMINI-PAYLOAD": payload,
    "X-GEMINI-SIGNATURE": createHmac("sha384", secret)
      .update(payload)
      .digest("hex"),
  };
}
async function call(endpoint, fields = {}, label = endpoint) {
  const response = await fetch(origin + endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: signedHeaders(endpoint, fields),
  });
  const body = await response.json();
  // Persist types only: account holdings, orders, identifiers, and credentials stay out of artifacts.
  const reason = safeWord(body?.reason);
  results.push({
    endpoint: label,
    status: response.status,
    reason,
    shape: shape(body),
  });
  console.log(`${label}: HTTP ${response.status}${reason ? " " + reason : ""}`);
  return { status: response.status, body };
}
async function publicGet(path) {
  const response = await fetch(origin + path, {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  return response.json();
}
/** Opens a websocket, collects messages for `ms`, runs `during` once open. */
function capture(url, headers, ms, during = async () => {}) {
  return new Promise((resolve) => {
    const messages = [];
    const outcome = { opened: false, messages };
    const socket = new WebSocket(url, { headers });
    const finish = (extra = {}) => {
      clearTimeout(timer);
      socket.terminate();
      resolve({ ...outcome, ...extra });
    };
    const timer = setTimeout(() => finish(), ms);
    socket.on("unexpected-response", (_req, res) =>
      finish({ http_status: res.statusCode }),
    );
    socket.on("error", (error) =>
      finish({ error: safeWord(error.code) ?? "error" }),
    );
    socket.on("message", (data) => {
      try {
        // Order IDs exceed double precision; keep long integers as strings.
        messages.push(
          JSON.parse(data.toString(), (_key, value, context) =>
            typeof value === "number" &&
            !Number.isSafeInteger(value) &&
            /^-?\d+$/.test(context?.source ?? "")
              ? context.source
              : value,
          ),
        );
      } catch {
        messages.push("unparseable");
      }
    });
    socket.on("open", async () => {
      outcome.opened = true;
      try {
        await during(socket, messages);
      } catch (error) {
        outcome.during_error = String(error?.message ?? error).slice(0, 200);
      }
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (predicate, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end && !predicate();)
    await sleep(100);
};

async function exerciseOrders() {
  const ticker = await publicGet("/v1/pubticker/btcusd");
  const bid = Number(ticker.bid);
  const ask = Number(ticker.ask);
  if (!(bid > 0 && ask > 0)) throw new Error("Sandbox ticker has no prices");
  // Far below the market, so these orders rest and never fill.
  const resting = (Math.floor(bid * 0.5 * 100) / 100).toFixed(2);
  const marketable = (Math.ceil(ask * 1.01 * 100) / 100).toFixed(2);
  const base = {
    symbol: "btcusd",
    amount: "0.00001",
    side: "buy",
    type: "exchange limit",
  };
  const run = Date.now().toString(36);

  // Repeated client order ID on two live orders.
  const duplicate = `faultline-dup-${run}`;
  const first = await call(
    "/v1/order/new",
    { ...base, price: resting, client_order_id: duplicate },
    "order/new resting",
  );
  const second = await call(
    "/v1/order/new",
    { ...base, price: resting, client_order_id: duplicate },
    "order/new repeated client id",
  );
  observations.repeated_client_order_id = {
    first_status: first.status,
    second_status: second.status,
    second_reason: safeWord(second.body?.reason),
  };
  const byClient = await call(
    "/v1/order/status",
    { client_order_id: duplicate },
    "order/status by client id",
  );
  observations.status_by_client_order_id = {
    is_array: Array.isArray(byClient.body),
    rows: Array.isArray(byClient.body) ? byClient.body.length : 1,
  };
  for (const placed of [first, second])
    if (placed.status === 200 && placed.body?.order_id !== undefined)
      await call(
        "/v1/order/cancel",
        { order_id: placed.body.order_id },
        "order/cancel",
      );

  // An immediately filled order, for fill and trade formats.
  const filled = await call(
    "/v1/order/new",
    {
      ...base,
      price: marketable,
      client_order_id: `faultline-ioc-${run}`,
      options: ["immediate-or-cancel"],
    },
    "order/new marketable IOC",
  );
  observations.marketable_ioc = {
    status: filled.status,
    is_live: filled.body?.is_live,
    is_cancelled: filled.body?.is_cancelled,
    executed: Number(filled.body?.executed_amount ?? 0) > 0,
  };
  await call(
    "/v1/mytrades",
    { symbol: "btcusd", limit_trades: 1 },
    "mytrades after fill",
  );

  // Version 1 private order events, while placing and cancelling a resting order.
  const events = await capture(
    `${wsOrigin}/v1/order/events`,
    signedHeaders("/v1/order/events"),
    15000,
    async (_socket, messages) => {
      await until(() => messages.some((m) => m?.type === "subscription_ack"));
      const placed = await call(
        "/v1/order/new",
        { ...base, price: resting, client_order_id: `faultline-ev-${run}` },
        "order/new during v1 events",
      );
      await sleep(1500);
      if (placed.body?.order_id !== undefined)
        await call(
          "/v1/order/cancel",
          { order_id: placed.body.order_id },
          "order/cancel during v1 events",
        );
      await sleep(2000);
    },
  );
  observations.v1_order_events = {
    opened: events.opened,
    http_status: events.http_status,
    message_types: [
      ...new Set(
        events.messages.flatMap((m) =>
          Array.isArray(m)
            ? m.map((e) => safeWord(e?.type))
            : [safeWord(m?.type)],
        ),
      ),
    ],
    shapes: [
      ...new Set(events.messages.map((m) => JSON.stringify(shape(m)))),
    ].map((s) => JSON.parse(s)),
  };

  // Current WebSocket API: depth snapshot, order entry, and order updates.
  const wsNonce = String(Math.floor(Date.now() / 1000));
  const wsPayload = Buffer.from(wsNonce).toString("base64");
  const fast = await capture(
    `${fastOrigin}?snapshot=-1`,
    {
      "X-GEMINI-APIKEY": key,
      "X-GEMINI-NONCE": wsNonce,
      "X-GEMINI-PAYLOAD": wsPayload,
      "X-GEMINI-SIGNATURE": createHmac("sha384", secret)
        .update(wsPayload)
        .digest("hex"),
    },
    20000,
    async (socket, messages) => {
      const send = (id, method, params) =>
        socket.send(JSON.stringify({ id, method, params }));
      send("sub", "subscribe", [
        "btcusd@depth",
        "btcusd@trade",
        "orders@account",
        "balances@account",
      ]);
      await until(() => messages.some((m) => m?.id === "sub"));
      await sleep(1500);
      send("place", "order.place", {
        symbol: "BTCUSD",
        side: "BUY",
        type: "LIMIT",
        timeInForce: "GTC",
        price: resting,
        quantity: "0.00001",
        clientOrderId: `faultline-fast-${run}`,
      });
      await until(
        () =>
          messages.some((m) => m?.e === "orderUpdate" && m?.X !== "NEW") ||
          messages.some((m) => m?.id === "place" && m?.status !== 200),
      );
      const live = messages.find(
        (m) => m?.e === "orderUpdate" && m?.i !== undefined,
      );
      if (!live) return;
      send("cancel", "order.cancel", { orderId: String(live.i) });
      await sleep(3000);
      // Cancelling our own already-cancelled order shows the error format.
      send("repeat-cancel", "order.cancel", { orderId: String(live.i) });
      await sleep(1500);
    },
  );
  const replies = fast.messages.filter((m) => m && m.id !== undefined);
  const depth = fast.messages.filter((m) => m?.e === "depthUpdate");
  observations.fast_api = {
    opened: fast.opened,
    http_status: fast.http_status,
    error: fast.error,
    reply_statuses: replies.map((m) => safeWord(m.result?.status)),
    order_id_digits: String(
      fast.messages.find((m) => m?.e === "orderUpdate")?.i ?? "",
    ).length,
    depth_ids: depth.slice(0, 6).map((d) => [Number(d.U), Number(d.u)]),
    replies: replies.map((m) => ({
      id: safeWord(m.id),
      status: m.status,
      error_code: m.error?.code,
      result: shape(m.result),
    })),
    order_update_statuses: fast.messages
      .filter((m) => m?.e === "orderUpdate")
      .map((m) => safeWord(m.X)),
    order_update_shape: shape(
      fast.messages.find((m) => m?.e === "orderUpdate") ?? null,
    ),
    first_depth_shape: shape(depth[0] ?? null),
    first_depth_levels: depth[0]
      ? { bids: depth[0].b?.length, asks: depth[0].a?.length }
      : null,
    depth_ids_contiguous: depth
      .slice(1)
      .every((d, i) => d.U === depth[i].u + 1),
    trade_shape: shape(
      fast.messages.find((m) => m && m.t !== undefined && m.e === undefined) ??
        null,
    ),
    balance_shape: shape(
      fast.messages.find((m) => m?.e === "balanceUpdate") ?? null,
    ),
    event_time_digits: String(
      fast.messages.find((m) => m?.E !== undefined)?.E ?? "",
    ).length,
  };
}

for (const [endpoint, fields] of [
  ["/v1/heartbeat", {}],
  ["/v1/balances", {}],
  ["/v1/orders", {}],
  ["/v1/mytrades", { symbol: "btcusd", limit_trades: 1 }],
  ["/v1/order/status", { client_order_id: "faultline-validation-nonexistent" }],
])
  await call(endpoint, fields);
const authenticated = results
  .slice(0, 4)
  .every((result) => result.status === 200);
if (values.orders && authenticated) {
  try {
    await exerciseOrders();
  } catch (error) {
    observations.order_error = String(error?.message ?? error).slice(0, 200);
  }
}
await writeFile(
  join(values.out, "contracts.json"),
  JSON.stringify(
    {
      origin,
      captured_at: new Date().toISOString(),
      mode: values.orders
        ? "sandbox orders, type-only"
        : "read-only, type-only",
      results,
      observations,
    },
    null,
    2,
  ) + "\n",
);
process.exitCode = authenticated ? 0 : 1;
