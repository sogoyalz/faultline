<img src="assets/icon.svg" width="64" height="64" alt="">

# Faultline

Correctness testing for trading bots under exchange failures. Run a bot against a
local Gemini-style exchange, inject reproducible faults, and get three verdicts
with the exact history entries that prove each failure.

Faultline is not affiliated with Gemini. It is a testing tool, not trading software.
The sample bots refuse real Gemini URLs. The exchange uses fixed fake credentials
and binds to `127.0.0.1` by default.

## Try it

Requires Node.js 22 or newer. CI uses Node.js 24 LTS.

```sh
npm ci
npm run build

# Expected: duplicate execution and position failures; exits 1.
npm start -- run scenarios/lost-acks.yaml --bot naive --out runs/naive

# Expected: all three rules pass; exits 0.
npm start -- run scenarios/lost-acks.yaml --bot careful --out runs/careful
```

Open `runs/naive/report.html` for the report. Each output directory also contains
`history.jsonl`, `faults.jsonl`, `scenario.json`, and `result.json`. Output directories
must be new, so earlier evidence is never overwritten.

## Commands

```sh
npm start -- run scenarios/mixed.yaml --bot careful --repeat 3 --junit runs/junit.xml
npm start -- replay runs/naive
npm start -- check runs/naive/history.jsonl
npm start -- shrink runs/naive --repeat 3
npm start -- serve scenarios/healthy.yaml --port 8080
npm start -- list-faults
```

`run` also accepts `--seed N`, `--out DIR`, and `--bot ./adapter.mjs`. Repeated runs
use `run-1`, `run-2`, etc. inside the output directory. `replay` saves a fresh run
and compares its verdicts with the original. `check` reads the self-contained
history without starting a bot. For saved runs using an external adapter, `replay` and `shrink` require an explicit
`--bot ./trusted-adapter.mjs`; saved metadata cannot select executable code on its own.
JUnit output must also be a new file.

`shrink` preserves a majority-reproducing failed
rule while removing unnecessary faults and writes `minimal-scenario.json` plus
its validation runs.

| Exit code | Meaning                                                           |
| --------- | ----------------------------------------------------------------- |
| 0         | Requested checks pass, or utility command succeeds                |
| 1         | At least one correctness rule fails                               |
| 2         | Invalid usage, missing input, or invalid scenario                 |
| 3         | Runtime, adapter, or output failure; no successful run is implied |

## The three rules

1. **No intended order executes twice.** Distinct executed orders are grouped by
   runner-issued intent, so legitimate same-sized orders are not conflated.
2. **The bot's position matches the exchange.** All holdings are compared after
   the settle window, using integer decimal arithmetic.
3. **No trading on stale prices.** New orders beyond the freshness threshold fail;
   cancels remain allowed.

Passing safety checks does not mean every intent completed. Rejected or unresolved
intents appear separately in the report.

## Scenarios

```yaml
name: lost-acks
seed: 42
market:
  symbol: btcusd
  start_price: "60000.00"
workload:
  intents: 20
  amount: "0.001"
faults:
  - type: lost_ack
    on: order_new
    every: 5
    limit: 4
settle_ms: 250
check: [at_most_once, position, stale_prices]
```

Available faults: `lost_ack`, `late_ack`, `error_after_accept`, `rate_limit`,
`frozen_prices`, `silent_disconnect`, and `dropped_order_events`. Request faults
support `every`, `limit`, and `probability`; late replies also accept `delay_ms`.
Stream faults accept `after_intent`; freezes and dropped order events also accept
`for_ticks`. Frozen prices stop every market data channel (REST and every websocket API); a silent disconnect closes every websocket; dropped order
events silently lose private order events while `socket_sequence` gaps reveal it. See `scenarios/` for healthy,
lost-reply, frozen-price, and mixed examples.

Defaults include a 30-second settlement window, a 10-second stale-price threshold,
100 ms per logical tick, one tick per intent, and a 100 ms request deadline. The
checked-in examples use shorter settlement windows. Increase `ticks_per_intent`
to exercise price outages beyond the freshness threshold.

### Multiple markets

Use `markets` to simulate several pairs sharing one account. Existing `market`
scenarios remain supported; do not specify both keys.

```yaml
name: multiple-pairs
markets:
  - symbol: btcusd
  - symbol: ethusd
  - symbol: solusd
  - symbol: ethbtc
balances:
  btc: "1"
  usd: "1000000"
  eth: "10"
  sol: "100"
workload:
  intents: 16
  amount: "0.001"
settle_ms: 250
```

Intents rotate through the listed markets. Set `workload.symbols` to select a
subset or a different order. Each market accepts `start_price`, `price_step`, and
`liquidity`; omitted prices use catalog defaults. Prices and order amounts must
respect each market's precision and minimum size.

| Pair    | Minimum amount | Amount decimals | Price decimals |
| ------- | -------------- | --------------- | -------------- |
| BTC/USD | 0.00001 BTC    | 8               | 2              |
| ETH/USD | 0.001 ETH      | 6               | 2              |
| SOL/USD | 0.001 SOL      | 6               | 3              |
| ETH/BTC | 0.001 ETH      | 6               | 6              |

A `frozen_prices` fault can include `symbol: ethusd` to stop only that market's
feeds. Other markets stay fresh and tradable. Omitting `symbol` freezes all
markets. Run the examples with fresh automatic output directories:

```sh
npm start -- run scenarios/multi-market.yaml --bot careful
npm start -- run scenarios/market-outage.yaml --bot careful
```

The first should pass with no intent errors. The second should pass while
reporting rejected stale-market intents. With `--bot naive`, these examples
expose duplicate trades and stale-price trading respectively.

## Sample bots and adapters

The naive bot deliberately retries uncertain submissions with new client IDs and
uses stale prices. It should fail under injected faults. The careful bot submits
once per intent, reconciles uncertain responses, blocks unresolved submissions,
and refuses stale or disconnected prices. Both use signed requests, exact decimal
accounting, and IOC limit orders.

External modules export `createBot(options)` and implement the adapter contract in
`adapters/types.ts`. The runner passes the exchange URLs and fake credentials to
`start`. Adapters without `placeIntent` run autonomously and are compared against a
fresh fault-free control run; excess executions are reported as suspected
duplicates. See [design and adapter details](docs/design.md) for requirements and limits.

### Freqtrade and Hummingbot

Both adapters support BTC/USD, ETH/USD, SOL/USD, and ETH/BTC. They select markets
from the scenario. Freqtrade runs one process per quote currency, with separate
REST nonce sessions sharing the same account; Hummingbot uses one connector for
all configured pairs. Positions are reconstructed from each bot's own trade
records, including non-dollar quote assets.

After setting the installation paths described in the adapter READMEs:

```sh
npm start -- run scenarios/external-multi-market.yaml --bot dist/adapters/freqtrade/index.js
npm start -- run scenarios/external-multi-market.yaml --bot dist/adapters/hummingbot/index.js
```

Both healthy runs should execute in all four markets and pass every check. These
are autonomous probes, so the scenario gives them wall-clock time to trade;
use this example rather than the short sample-bot scenarios.

`adapters/freqtrade` runs an unmodified [Freqtrade](https://www.freqtrade.io/)
process in live mode against the simulated exchange. See
[its README](adapters/freqtrade/README.md) for setup and current findings. In
short: Freqtrade passes healthy, late-reply, and rate-limit scenarios, but when an
accepted order's reply is lost or replaced by an error, it places a second order
and never reconciles the first, so its holdings drift from the exchange. It also
trades on frozen market data.

`adapters/hummingbot` runs [Hummingbot](https://hummingbot.org/)'s Gemini
connector, which uses Gemini's current WebSocket API for market data, order
events, and order entry. See [its README](adapters/hummingbot/README.md). It
recovers lost replies by client order ID, but resends an order after an error
reply (holding double, knowingly), and when order events are lost it can take up
to two minutes to notice a fill.

## Tests and development

```sh
npm test
npm run typecheck
npm run lint
npm run format:check
```

The suite covers HTTP/WebSocket behavior, all seven faults, CCXT and CCXT Pro
contracts, planted bot failures,
ledger properties, checker edge cases, CLI workflows, shrinking, deterministic
schedules, and 200 seeded careful-bot runs. `npm test` builds first and discovers
source tests only. Freqtrade and Hummingbot integration tests run only when
`FAULTLINE_FREQTRADE` or `FAULTLINE_HUMMINGBOT_PYTHON` points to an installation.
CI installs pinned versions of both bots and runs their integration suites,
including the four-market scenario. Release packaging waits for those jobs.

Version 0.3.0 can also be built as a distribution archive. See
[release instructions](docs/releases.md) and the [changelog](CHANGELOG.md).

## Docker

```sh
docker build -t faultline .
docker run --rm -p 127.0.0.1:8080:8080 faultline
```

The image starts the healthy standalone exchange. To run a scenario and retain
reports, mount a writable directory and override the command:

```sh
docker run --rm -v "$PWD/runs:/results" faultline \
  run scenarios/lost-acks.yaml --bot careful --out /results/careful
```

## Scope

This is a local checker with deliberately simplified BTC/USD, ETH/USD, SOL/USD,
and ETH/BTC markets. It is not a backtester or a production exchange emulator.
Public market metadata is checked against recorded Gemini sandbox responses.
CCXT and CCXT Pro interoperability is tested locally, and unmodified Freqtrade
and Hummingbot's Gemini connector trade against the simulator. REST and websocket formats, including order
placement and cancellation, were checked against the Gemini sandbox; see
`test/fixtures/gemini-sandbox/README.md` for what was and was not established. See [design and limits](docs/design.md) for the matching model,
time model, adapter assumptions, and remaining integration work.

## Ownership and lawful use

Copyright © 2026 Sourav Goyal. Sourav Goyal retains copyright in the original
Faultline code. The software is made available under the [MIT License](LICENSE);
users must preserve its copyright and permission notices in copies or substantial
portions of the software.

Faultline is intended for lawful, authorized testing. Its availability does not
authorize fraud, unauthorized access, market manipulation, or other unlawful
activity. Suspected unlawful use or infringement of the copyright holder’s rights
may be reported to the relevant platform or authorities, and legal remedies may
be pursued where applicable.

This notice does not add restrictions to or replace the MIT License. Uses covered
by that license do not require separate permission; uses outside the permissions
granted by the license or applicable law require prior written authorization from
Sourav Goyal.

## Security boundaries

Use only trusted adapter modules: they execute with your account’s file and network
permissions. Saved histories are diagnostic evidence, not signed or tamper-proof
records. The simulator uses public fake credentials and is intended for a trusted
local environment; do not expose its port to the internet or supply real trading
credentials. Long runs retain histories and orders in memory, so resource usage
grows with workload size. See [security review](docs/security-review.md) for
verified checks and remaining limitations.
