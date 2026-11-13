import { Buffer } from "node:buffer";
import process from "node:process";
import console from "node:console";
const { fetch, AbortSignal } = globalThis;
import { createHmac } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { join } from "node:path";

// This diagnostic cannot target production and never submits or cancels orders.
const origin = "https://api.sandbox.gemini.com";
const { values } = parseArgs({
  options: {
    "key-file": { type: "string" },
    "secret-file": { type: "string" },
    out: { type: "string", default: "runs/sandbox-validation" },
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
for (const [endpoint, fields] of [
  ["/v1/heartbeat", {}],
  ["/v1/balances", {}],
  ["/v1/orders", {}],
  ["/v1/mytrades", { symbol: "btcusd", limit_trades: 1 }],
  ["/v1/order/status", { client_order_id: "faultline-validation-nonexistent" }],
]) {
  const payload = Buffer.from(
    JSON.stringify({ request: endpoint, nonce: String(++nonce), ...fields }),
  ).toString("base64");
  const response = await fetch(origin + endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "X-GEMINI-APIKEY": key,
      "X-GEMINI-PAYLOAD": payload,
      "X-GEMINI-SIGNATURE": createHmac("sha384", secret)
        .update(payload)
        .digest("hex"),
    },
  });
  const body = await response.json();
  // Persist types only: account holdings, orders, identifiers, and credentials stay out of artifacts.
  const reason =
    typeof body.reason === "string" && /^[A-Za-z]+$/.test(body.reason)
      ? body.reason
      : undefined;
  results.push({
    endpoint,
    status: response.status,
    reason,
    shape: shape(body),
  });
  console.log(
    `${endpoint}: HTTP ${response.status}${reason ? " " + reason : ""}`,
  );
}
await writeFile(
  join(values.out, "contracts.json"),
  JSON.stringify(
    {
      origin,
      captured_at: new Date().toISOString(),
      mode: "read-only, type-only",
      results,
    },
    null,
    2,
  ) + "\n",
);
const authenticated = results
  .slice(0, 4)
  .every((result) => result.status === 200);
process.exitCode = authenticated ? 0 : 1;
