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
history without starting a bot. `shrink` preserves a majority-reproducing failed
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
`frozen_prices`, and `silent_disconnect`. Request faults support `every`, `limit`,
and `probability`; late replies also accept `delay_ms`. Stream faults accept
`after_intent`; freezes also accept `for_ticks`. See `scenarios/` for healthy,
lost-reply, frozen-price, and mixed examples.

Defaults include a 30-second settlement window, a 10-second stale-price threshold,
100 ms per logical tick, one tick per intent, and a 100 ms request deadline. The
checked-in examples use shorter settlement windows. Increase `ticks_per_intent`
to exercise price outages beyond the freshness threshold.

## Sample bots and adapters

The naive bot deliberately retries uncertain submissions with new client IDs and
uses stale prices. It should fail under injected faults. The careful bot submits
once per intent, reconciles uncertain responses, blocks unresolved submissions,
and refuses stale or disconnected prices. Both use signed requests, exact decimal
accounting, and IOC limit orders.

External modules export `createBot(options)` and implement the adapter contract in
`adapters/types.ts`. The runner passes the exchange URLs and fake credentials to
`start`. See [design and adapter details](docs/design.md) for requirements and limits.

## Tests and development

```sh
npm test
npm run typecheck
npm run lint
npm run format:check
```

The suite covers HTTP/WebSocket behavior, all six faults, planted bot failures,
ledger properties, checker edge cases, CLI workflows, shrinking, deterministic
schedules, and 200 seeded careful-bot runs. `npm test` builds first and discovers
source tests only.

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

This is a working local checker with a deliberately simplified BTC/USD market.
It is not a backtester or a production exchange emulator. Public BTC/USD metadata is checked against a recorded Gemini sandbox response.
CCXT interoperability is tested locally with documented adapter workarounds.
Authenticated sandbox behavior and independent trading strategies remain unverified. See [design and limits](docs/design.md) for the matching model,
time model, adapter assumptions, and remaining integration work.

MIT licensed.
