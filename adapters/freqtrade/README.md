# Freqtrade adapter

Runs an unmodified [Freqtrade](https://www.freqtrade.io/) process in live mode
against the Faultline exchange. Nothing in Freqtrade or CCXT is patched; the
adapter only points CCXT's Gemini URLs at the local exchange.

## Setup

Freqtrade is a Python application. Install it into its own environment, for
example with [uv](https://docs.astral.sh/uv/):

```sh
uv venv --python 3.13 .freqtrade
uv pip install --python .freqtrade/bin/python freqtrade
export FAULTLINE_FREQTRADE="$PWD/.freqtrade/bin/freqtrade"
```

Tested with Freqtrade 2026.10 and CCXT 4.5.92.

## Running

```sh
npm run build
node dist/src/cli.js run scenarios/freqtrade-healthy.yaml \
  --bot dist/adapters/freqtrade/index.js
node dist/src/cli.js run scenarios/freqtrade-lost-ack.yaml \
  --bot dist/adapters/freqtrade/index.js
```

Set `FAULTLINE_FREQTRADE_KEEP=1` to keep Freqtrade's working directory (config,
database, and `freqtrade.log`); its path is printed when the run ends.
`FAULTLINE_FREQTRADE_STRATEGY` selects another strategy in `strategies/`. The
frozen-price scenario needs the cycling strategy:

```sh
FAULTLINE_FREQTRADE_STRATEGY=FaultlineCycle node dist/src/cli.js run \
  scenarios/freqtrade-frozen-prices.yaml --bot dist/adapters/freqtrade/index.js
```

`npm test` includes `test/freqtrade.test.ts`, which runs only when
`FAULTLINE_FREQTRADE` is set. Each Freqtrade run takes about 30 seconds, plus a
fault-free control run.

## How it is measured

Freqtrade is autonomous, so Faultline runs a fresh fault-free control first and
compares executed orders (see `docs/design.md`).

The `FaultlineProbe` strategy signals an entry on every candle and never exits,
with `max_open_trades: 1` and a 60 USD stake. A correct bot therefore holds
exactly one 0.001 BTC position. The strategy has no market logic on purpose:
anything beyond one execution comes from Freqtrade's order and error handling.

`FaultlineCycle` also enters on every candle, but exits any trade after three
seconds, so Freqtrade keeps placing orders during a run. After each exit,
Freqtrade locks the pair until the next one-minute candle, so it enters about once
a minute; the frozen-price scenario runs 2.5 minutes with an 80-second freeze.

The bot position is what Freqtrade's own records imply: the starting balances,
plus every filled amount on the orders of its open and closed trades, valued at
each order's average price. The adapter reads these from Freqtrade's REST API.

Gemini supports only limit orders, so every Freqtrade order type is set to
`limit`. Freqtrade uses REST polling for Gemini; it does not use the websocket
APIs.

## Findings (Freqtrade 2026.10)

| Fault                                    | Result                                    |
| ---------------------------------------- | ----------------------------------------- |
| None                                     | Pass                                      |
| `lost_ack` on the first order            | Duplicate execution; holdings never agree |
| `error_after_accept` on the first order  | Duplicate execution; holdings never agree |
| `late_ack`, 3 s (under CCXT's timeout)   | Pass                                      |
| `rate_limit`, first two orders           | Pass                                      |
| `frozen_prices`, 80 s (`FaultlineCycle`) | Trades on frozen prices                   |

When the reply to an accepted order is lost or replaced by an error, CCXT raises a
network or exchange error. Freqtrade's `create_order` does not retry, logs
"Unable to create trade", and keeps no record of the order. On the next loop the
entry signal is still present, so it places a second order. The first order is
filled on the exchange but unknown to Freqtrade, so the account holds 0.002 BTC
while Freqtrade tracks 0.001 BTC, and nothing reconciles the difference.

CCXT attaches a millisecond client order ID to every Gemini order, so the first
order could be recovered with `/v1/order/status`; Freqtrade does not record that
ID before sending.

During an 80-second market data freeze (REST tickers and candles keep returning
the last price), Freqtrade placed a buy, a sell, and another buy at the frozen
price. It has no check for a ticker that has stopped changing. Its holdings
stayed correct; the stale-price check fails.

These are results against the simulator, not against Gemini itself.

The bundled probe supports BTC/USD only. It rejects multi-market and non-BTC/USD
scenarios before launching; use a custom adapter to exercise those markets.
