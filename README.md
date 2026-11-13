<img src="assets/icon.svg" width="64" height="64" alt="">

# Faultline

A correctness checker for trading bots, under development. The first slice is two
sample bots and their adapter contract, exercised against a local HTTP/WebSocket
test server.

Faultline is not affiliated with Gemini. This is a testing tool, not trading software.
The sample bots refuse URLs containing `gemini.com` and do not follow redirects.
Use fake credentials and a local test exchange.

## Run the tests

Requires Node.js 22 or newer (CI uses Node.js 24 LTS).

```sh
npm ci
npm test
npm run typecheck
npm run lint
npm run format:check
npm run build
```

The tests demonstrate both intended failure and safe behavior:

| Situation                             | Naive bot                             | Careful bot                                                    |
| ------------------------------------- | ------------------------------------- | -------------------------------------------------------------- |
| Accepted order, lost/late/error reply | Retries with a new ID; executes twice | Looks up the original client ID                                |
| Status temporarily missing            | Blind retry                           | Bounded reconciliation; never assumes absence proves rejection |
| Outcome remains unknown               | Can duplicate                         | Throws `UncertainOrderError`, retaining the pending intent     |
| Same intent issued concurrently       | Places separate orders                | Serializes and deduplicates                                    |
| Frozen or disconnected prices         | Uses last known price                 | Refuses new submissions                                        |
| Partial fill                          | Counts acknowledged amount            | Counts observed cumulative amount once per order               |
| HTTP 429                              | Blind retry                           | Backs off, returns the rejection; caller may retry             |

## Use a bot through its adapter

After `npm run build`, import the adapter from JavaScript:

```js
import { CarefulBot } from "./dist/adapters/index.js";

const bot = new CarefulBot({
  timeoutMs: 1000,
  staleMs: 10000,
  attempts: 3,
  retryMs: 100,
});

await bot.start({
  restUrl: "http://127.0.0.1:8080",
  wsUrl: "ws://127.0.0.1:8080/v1/marketdata/btcusd",
  apiKey: "faultline-test-key",
  apiSecret: "faultline-test-secret",
});

try {
  // Issue after the exchange publishes a trade price. With no price yet,
  // placeIntent rejects, and the caller can issue that intent later.
  await bot.placeIntent({ id: "i-001", side: "buy", amount: "0.001" });
  console.log(await bot.position());
} finally {
  await bot.stop();
}
```

The exchange must provide `/v1/balances`, `/v1/order/new`, and
`/v1/order/status`, plus a Gemini v1-style market stream with
`{ "type": "update", "events": [{ "type": "trade", "price": "60000.00" }] }`.
Heartbeats and invalid messages never reset the freshness timer. Requests use
base64 JSON payloads, HMAC-SHA384 signatures, and increasing session nonces.

Both bots trade only BTC/USD, using immediate-or-cancel limit orders at the latest
trade price. Position starts from exchange balances, then changes only from order
responses the bot observes. BTC and USD accounting uses eight-decimal integer
units; fees are not modeled. Partial fills use cumulative executed amount and
average execution price. Create a new bot instance for each run; intent state is
in memory and is not crash durable.

The careful bot intentionally favors avoiding duplicates over completing every
intent. After an uncertain result, calling `placeIntent` again with the same ID
continues reconciliation without submitting a new order. A confirmed HTTP 429
permits a later submission. Other failures remain uncertain, including malformed
responses and status-not-found. Reusing an intent ID with different fields is an
error. `position()` reports locally observed holdings; it does not silently replace
them with exchange balances. Unresolved orders may therefore leave a mismatch,
which the future runner must report rather than treating as a pass.

## Current scope

Implemented: strict TypeScript, shared adapter, signed client, market stream,
naive/careful bots, local integration tests, formatting/linting, and CI.

Still to build: the standalone fake exchange and ledger, seeded fault scheduler,
history recorder, three correctness checkers, scenario runner, shrinker, CLI, and
HTML reports. The HTTP server in `test/` is a focused test fixture, not the fake
exchange implementation. No live Gemini sandbox fixtures have been recorded;
these tests do not establish full Gemini API compatibility.
