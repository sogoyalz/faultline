# Design and limits

## What is implemented

The runner starts a local exchange and an adapter, issues numbered intents, ends
fault injection, waits for settlement, and compares recorded behavior with the
exchange ledger. Every run produces a self-contained JSON Lines history, normalized
scenario, result JSON, deterministic fault-decision log, and static HTML report.

Seven authenticated POST endpoints cover order creation, status, cancel, active
orders, fills, balances, and heartbeat. Two public endpoints expose symbols and
symbol details. The WebSocket route is `/v1/marketdata/btcusd` and emits trade
updates. Private requests require the fixed fake credentials, matching request
path, increasing nonce, empty body, and HMAC-SHA384 signature.

The exchange uses one account and BTC/USD. Both assets use eight decimal places
internally. Prices must be multiples of one USD cent; minimum order size is
0.0001 BTC. Balances are conserved with a synthetic counterparty, and resting
orders reserve funds. Orders match against a single synthetic quote, with
per-order liquidity replenished on each tick. Marketable resting orders are
processed in price/arrival order. IOC orders cancel any unfilled remainder.
This is not a multi-participant order book, and there are no fees.

Repeated client IDs are intentionally accepted as distinct orders. A client ID
alone is not an idempotency guarantee. Status lookup returns the earliest matching
order when a client ID was reused. The careful bot avoids this ambiguity by making
one submission and reconciling its outcome.

## Faults and time

Four REST faults trigger on numbered order requests: lost acknowledgement, late
acknowledgement, error after acceptance, and rate limiting. Rate limiting rejects
selected requests before processing. It is count-based, rather than a wall-clock
window. Multiple eligible REST faults are resolved in scenario order; at most one
fires per request. Late replies use real transport timers, without blocking later
request processing.

Frozen prices and silent disconnects trigger at a runner intent number. Freezing
suppresses price updates for a fixed number of ticks. Silent disconnect terminates
the socket without a WebSocket close frame. The sample bots do not reconnect;
the careful bot continues to refuse trades after disconnection.

The runner advances logical time by `tick_ms` per tick. Each intent advances
`ticks_per_intent` ticks before execution. The sample bots receive this same clock.
The standalone server advances ticks on a wall-clock interval. Stream faults
specified by `after_intent` require the runner; standalone mode has no intent
source. Socket delivery and request deadlines still use real time.

Each fault has a random stream derived from the seed and its index. Appending a
fault preserves earlier streams. Inserting or reordering faults requires explicit
`index` values if stream identity must remain stable. Shrinking preserves these
indexes. Normalized fault logs omit response timestamps and history sequence
numbers; those can change with transport timing.

## Verdicts

- **At most once:** more than one distinct order with positive executions for a
  runner intent is a failure. Multiple partial fills of one order are allowed.
  Evidence identifies the fill entries, which include order and client IDs.
- **Position:** after the settle window, all reported assets must agree numerically
  with exchange balances. Missing assets fail, even when the exchange balance is
  zero. The final-state entry is included as evidence.
- **Stale prices:** a new-order request without any prior price, or more than
  `stale_ms` after the latest emitted price, fails. Cancels remain allowed.

The price checker measures exchange emission, not a third-party bot's internal
receipt timestamp. An external adapter must use the supplied logical clock for
comparable freshness behavior. Position checking currently measures the final
snapshot; it does not measure transient mismatch recovery times.

Rejected and unresolved intents are reported separately. Passing the safety rules
does not guarantee that every requested trade completed. Expected transport and
market-availability failures can leave an intent uncompleted. Unexpected adapter
exceptions abort the run with exit code 3; they never produce a passing verdict.

The shrinker retains a candidate only when the **same rule** fails in a strict
majority of reruns. It repeats deletions until no single remaining fault can be
removed under that predicate, then validates again. This is deletion-minimal under
observed reruns, not a proof of global minimum size or deterministic reproduction.

## External adapters

Use `--bot ./adapter.mjs`. The module must export `createBot(options)` and return
an object with asynchronous `start(env)`, `placeIntent(intent)`, `position()`, and
`stop()` methods. See `adapters/types.ts`. `start` must finish initialization and
wait for a usable initial price. `placeIntent` must await all submissions belonging
to that intent before returning. The runner attributes requests to the active
intent. `position` returns decimal strings by lowercase asset name, including BTC
and USD. `stop` must release the adapter's sockets and child processes.

Adapters can wrap a process in another language. They must direct its exchange
traffic to the provided URLs and use the fake credentials. Only use local adapter
modules you intend to execute. Autonomous bots without an intent interface are
supported for manual API experiments via `serve`, but automated control-run
comparison and suspected-duplicate classification are not implemented.

## Validation boundary

Tests cover planted bot bugs, ledger conservation properties, checker edge cases,
authentication, API shapes, deterministic scheduling, actual failure shrinking,
CLI exit codes, and 200 seeded careful-bot runs. API shape tests are synthetic.
No real Gemini sandbox recordings or third-party bot compatibility results are
claimed. Sandbox fixtures, external bot evaluations, private order events, v2
faults, and transient recovery measurement remain future integration work.

## Evidence integrity and operational behavior

History records snapshot their payloads at insertion time; later changes to orders
or trade arrays cannot rewrite earlier evidence. Final balances are validated as
nonnegative decimal strings even when both sides contain identical text. Saved
fill evidence must refer to an issued intent and a nonempty order ID.

Partial-fill average prices are calculated from accumulated integer execution
value, avoiding repeated rounding of earlier averages. Counterparty exhaustion
leaves an order unfilled, and IOC orders cancel the remainder without leaking
reserved funds. The ledger still rounds each individual quote transfer to its
smallest unit; an average price is not a substitute for exact trade-level cash
accounting in an external adapter.

The CLI rejects an existing output directory before executing an adapter. Reports
separate safety verdicts, acknowledged intents, executed orders, and rejected or
unresolved intents. Evidence links expand their history entries, and the history
can be filtered to faults and failure evidence. The report remains readable with
JavaScript disabled.
