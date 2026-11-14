# Hummingbot adapter

Runs [Hummingbot](https://hummingbot.org/)'s Gemini connector against the
Faultline exchange. The connector's order placement, websocket order entry, REST
fallback, order tracking, and reconciliation code run unmodified.

## How it runs

`driver.py` runs the real `GeminiExchange` connector on Hummingbot's own clock,
without the interactive client. It changes only the connector's two URL
constants (`REST_URL`, `WSS_URL`), which have no configuration setting.

The driver's strategy loop is deliberately minimal, like a typical Hummingbot
script: every second, for each configured pair with no acquired position and no order
in flight, it buys 0.001 base units at the best ask. A correct bot acquires one
position per pair. In-flight orders and fills are tracked separately per pair.

The bot position is the starting balance plus every fill Hummingbot emitted as an
`OrderFilled` event. The driver exposes these on a local HTTP API for the
TypeScript adapter.

The connector uses Gemini's current WebSocket API (`wss://ws.gemini.com`) for
market data, order events, balance updates, and order entry, falling back to REST
for orders when the websocket fails. Faultline serves that API at its root path;
see `docs/design.md`.

## Setup

```sh
uv venv --python 3.12 .hummingbot
uv pip install --python .hummingbot/bin/python hummingbot
export FAULTLINE_HUMMINGBOT_PYTHON="$PWD/.hummingbot/bin/python"
```

Tested with Hummingbot 20260922 (PyPI).

## Running

```sh
npm run build
node dist/src/cli.js run scenarios/hummingbot-healthy.yaml \
  --bot dist/adapters/hummingbot/index.js
FAULTLINE_HUMMINGBOT_DELAY=2 node dist/src/cli.js run \
  scenarios/hummingbot-dropped-order-events.yaml \
  --bot dist/adapters/hummingbot/index.js
```

- `FAULTLINE_HUMMINGBOT_KEEP=1` keeps the working directory with
  `hummingbot.log` and prints its path.
- `FAULTLINE_HUMMINGBOT_DELAY` delays the first order after the connector is
  ready, so it lands inside a stream fault window.
- `npm test` includes `test/hummingbot.test.ts` when
  `FAULTLINE_HUMMINGBOT_PYTHON` is set.

The driver creates its configuration directory inside its temporary working
directory. Fill amounts and prices are passed as decimal strings; the adapter
updates both the base and quote assets without a floating-point conversion.

## Findings (Hummingbot 20260922)

| Fault                                   | Result                                                       |
| --------------------------------------- | ------------------------------------------------------------ |
| None                                    | Pass                                                         |
| `lost_ack` on the first order           | Pass: recovered by client order ID over REST                 |
| `late_ack`, 3 s                         | Pass                                                         |
| `rate_limit`, first two order requests  | Pass: order marked failed, then placed again                 |
| `error_after_accept` on the first order | Duplicate execution, tracked: holdings agree                 |
| `dropped_order_events` for 10 s         | Pass at settlement, but a fill can go unseen for up to 2 min |

**Lost replies.** When an `order.place` acknowledgement never arrives, the
connector waits 10 seconds, then looks the order up by client order ID over REST
before deciding whether to retry. No duplicate is placed.

**Error after acceptance.** The connector treats any non-400 error on
`order.place` (here 500) as "not executed" and resends the order over REST with
the same client order ID. Faultline accepts the repeated client ID as a new order,
so both execute. Hummingbot logs `filled 0.00200000/0.00100000` and reports both
fills, so its holdings remain correct, but it holds twice the intended position.
The Gemini sandbox also accepts a repeated client order ID on a second live
order (see `test/fixtures/gemini-sandbox/README.md`), so this is how Gemini
behaves, not a simulator artifact. Whether Gemini can answer `order.place` with an
error after executing it has not been observed.

**Dropped order events.** With order events lost while the connection stays up,
the connector learns the order ID from the `order.place` reply, but does not
notice the fill until its next order status poll. Hummingbot polls on 120-second
clock boundaries while its user stream has received any message within the last
60 seconds, and every 5 seconds only after that, so a fill can go unseen for up
to about two minutes. In the latest run the order happened 12 seconds before a
poll, and the fill was noticed then. (Earlier runs measured 55 and 119 seconds,
partly because Faultline's order acknowledgement then lacked the order ID, which
the sandbox showed it includes.) The `longest_divergence_ms` field of the position
verdict records this window.

These are results against the simulator, not against Gemini itself.

The adapter supports every market in the scenario: BTC/USD, ETH/USD, SOL/USD,
and ETH/BTC. Run the four-market example:

```sh
npm start -- run scenarios/external-multi-market.yaml --bot dist/adapters/hummingbot/index.js
```

The expected healthy result is four executed orders, one in each market, and all
three checks passing. Fault scenarios may intentionally produce failing verdicts;
a failed correctness rule is distinct from an adapter startup/runtime error.
