# Design and limits

## What is implemented

The runner starts a local exchange and an adapter, issues numbered intents, ends
fault injection, waits for settlement, and compares recorded behavior with the
exchange ledger. Every run produces a self-contained JSON Lines history, normalized
scenario, result JSON, deterministic fault-decision log, and static HTML report.

Authenticated POST endpoints cover order creation, status, cancel, cancel all and
cancel session, active orders, fills, balances, and heartbeat. Public GET
endpoints cover symbols, symbol details (one symbol or `all`), `v1/pubticker`, `v2/ticker`, `v1/book`,
`v1/trades`, `v2/candles` (1m through 1day), and `v1/pricefeed`. The root path
serves the `currencyData` block of Gemini's public site, which CCXT reads for
market precision.

Private requests require the fixed fake credentials, matching request path,
increasing nonce, and HMAC-SHA384 signature. Nonces may be strings or numbers, in
seconds or milliseconds, and may be fractional (clients with time-based keys send
fractional seconds); they are compared numerically. `client_order_id` is optional
on new orders, as on Gemini. The signed payload is authoritative.
A request body is accepted only if every field it contains repeats the signed
payload exactly, as CCXT sends it; a body that adds or changes a field is
rejected.

Four websocket routes are served:

- `/v1/marketdata/btcusd` emits a trade update per tick.
- `/v2/marketdata` accepts `subscribe` requests for `l2` and `candles_<timeframe>`.
  An `l2` subscription receives an initial `l2_updates` snapshot (with `trades`
  and `auction_events`), then level changes and a `trade` message per tick.
  Candle subscriptions receive recent candles, then the current candle per tick.
- `/v1/order/events` requires the same signed headers as REST, with
  `request: "/v1/order/events"`, and shares the REST nonce sequence. It sends a
  `subscription_ack`, `initial` events for live orders, then `accepted`, `booked`,
  `fill`, `cancelled`, and `closed` events as arrays, honoring `eventTypeFilter`
  and `symbolFilter`. Every message carries `socket_sequence`; the acknowledgement
  is sequence zero.

- `/` serves Gemini's current WebSocket API (production `wss://ws.gemini.com`).
  Requests are `{id, method, params}` and answered with `{id, status, result}` or
  `{id, status, error: {code, msg}}`. Methods: `subscribe`, `unsubscribe`,
  `list_subscriptions`, `ping`, `time`, `order.place`, `order.cancel`, and
  `order.cancel_all`. Streams: `btcusd@trade`, `btcusd@depth` (contiguous `U`/`u`
  update IDs; `?snapshot=-1` sends the full book on subscribe), `orders@account`
  (`orderUpdate` events with statuses NEW, OPEN, PARTIALLY_FILLED, FILLED, and
  CANCELED; `Z` is the last execution quantity on fills and the cumulative
  quantity otherwise), and `balances@account`. Account streams and order entry
  require handshake authentication: `X-GEMINI-NONCE` in epoch seconds within 30
  seconds, `X-GEMINI-PAYLOAD` as base64 of the nonce, and `X-GEMINI-SIGNATURE` as
  the HMAC-SHA384 of that payload. Event times are nanoseconds. Only GTC and IOC
  limit orders are accepted; maker-or-cancel is rejected.

Order-request faults apply to `order.place` exactly as to `/v1/order/new`, sharing
one request count: a lost reply sends no acknowledgement, a late reply delays it,
an error after acceptance answers status 500 (code -1000), and a rate limit
answers 429 (code -1003) without placing the order. Both order paths count for the
stale-price check.

The version 2 market data and order events routes send heartbeats every five
seconds. Order events are
published synchronously as the exchange processes a request, so they can arrive
before the REST reply, and still arrive when that reply is lost.

The book quotes a single price: bid and ask are equal, with depth equal to the
configured liquidity (limited by counterparty funds). Candles before the
exchange started are synthetic, flat at the starting price with zero volume.
Each tick prints a synthetic 0.001 base-asset trade in every unfrozen market.

The exchange uses one shared account across BTC/USD, ETH/USD, SOL/USD, and
ETH/BTC, with a separate book and price stream per market. Every asset uses eight
decimal places internally. Market-specific minimum sizes and precision come from
the recorded sandbox metadata (see the README table). Balances are conserved
with a synthetic counterparty, and resting
orders reserve funds. Orders match against a single synthetic quote, with
per-order liquidity replenished on each tick. Marketable resting orders are
processed in price/arrival order. IOC orders cancel any unfilled remainder.
This is not a multi-participant order book, and there are no fees.

Repeated client IDs are accepted as distinct orders, as the Gemini sandbox does.
A client ID alone is not an idempotency guarantee. Status lookup by client ID
returns an array, as on the sandbox; with a reused client ID the sandbox returned
one row, and Faultline returns the earliest matching order. Unknown orders are
HTTP 404. Order IDs have 17 digits, beyond exact JavaScript numbers, and the
exchange parses request JSON without losing their precision. The careful bot avoids this ambiguity by making
one submission and reconciling its outcome.

Repeated client order IDs are accepted as distinct orders on every path.

## Faults and time

Four REST faults trigger on numbered order requests: lost acknowledgement, late
acknowledgement, error after acceptance, and rate limiting. Rate limiting rejects
selected requests before processing. It is count-based, rather than a wall-clock
window. Multiple eligible REST faults are resolved in scenario order; at most one
fires per request. Late replies use real transport timers, without blocking later
request processing.

Frozen prices, silent disconnects, and dropped order events trigger at a runner
intent number. Freezing stops every market data channel for a fixed number of
ticks: websockets send no updates, and REST tickers, books, and candles keep
returning the frozen price while matching continues at the moving price. Frozen
data does not count as a fresh price for the stale-price check. Silent disconnect
terminates every websocket without a close frame and refuses new ones until
faults end. Dropped order events withhold private order events for a fixed number
of ticks while heartbeats continue; each dropped event still consumes a
`socket_sequence` number, so a careful client can detect the gap. The sample bots do not reconnect;
the careful bot continues to refuse trades after disconnection.

The runner advances logical time by `tick_ms` per tick. Each intent advances
`ticks_per_intent` ticks before execution. The sample bots receive this same clock.
The standalone server advances ticks on a wall-clock interval. Stream faults
specified by `after_intent` require the runner; standalone mode has no intent
source. Socket delivery and request deadlines still use real time.

Timestamps shown to clients (candles, trades, fills, order events, heartbeats)
never run behind the real clock and never go backward. Bots compare exchange
timestamps with their own clock; for example, Freqtrade looks up an order's fills
by time. History timestamps remain logical.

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
  `stale_ms` after the latest emitted price, fails. Cancels remain allowed. Any
  fresh market data delivery counts as an emitted price: a websocket update, or
  a successful REST ticker, book, candle, or price feed reply.

The price checker measures exchange emission, not a third-party bot's internal
receipt timestamp. An external adapter must use the supplied logical clock for
comparable freshness behavior. During the settle window the runner samples bot
and exchange holdings about every 50 ms. When a mismatch was observed in that window, the
position verdict reports `recovery_ms`: the elapsed settle time of the first
matching sample after the last mismatch, or `null` if holdings never agreed. This
is observed recovery at sampling resolution, not an exact convergence time.

For autonomous adapters, holdings are also sampled about every 250 ms from the
end of `start` until `quiesce` returns (`position_watch` history entries). The
position verdict reports `longest_divergence_ms`: the longest observed span, over
the whole run, from a sample where holdings differed to the next sample where they
agreed. It is informational and does not fail the check; a bot can be correct at
settlement while having been wrong for minutes.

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
modules you intend to execute.

### Autonomous adapters

An adapter may omit `placeIntent`. It must then implement `quiesce()`, which stops
new submissions and awaits outstanding work. The runner advances market ticks
(`tick_ms` apart) instead of issuing intents, calls `quiesce`, then settles.

Before each faulted autonomous run, the runner performs a fresh fault-free control
run of the same scenario with a new adapter instance. The `at_most_once` verdict
then compares distinct orders with positive executions against the control. More
executions than the control fail with `certainty: "suspected"`: a strategy may
legitimately trade differently under faults, so this is a signal for review, not
proof of duplication. Equal or fewer executions pass, also marked suspected,
because intent-level uniqueness is not observable. Saved runs include the control
under `control/`, and the report links to it. Position and stale-price checks
apply unchanged.

If `quiesce` cannot drain the bot's outstanding orders in time, an adapter should
return rather than fail: unresolved orders are a finding, and the settlement
window and position check record what happens next. The Freqtrade and Hummingbot
adapters do this.

## Validation boundary

Tests cover planted bot bugs, ledger conservation properties, checker edge cases,
authentication, API shapes, deterministic scheduling, actual failure shrinking,
CLI exit codes, and 200 seeded careful-bot runs. Public BTC/USD metadata is compared with a live sandbox fixture recorded on
2026-11-13. Authenticated API shape tests remain synthetic. CCXT client tests
cover loading markets, balances, order creation, cancellation, status, fills, and
lost-reply recovery, with the workarounds described below. Independent trading
Unmodified Freqtrade and Hummingbot's Gemini connector are exercised in
integration tests that run when those tools are installed (see
`adapters/freqtrade` and `adapters/hummingbot`). Websocket and REST formats were
checked against the Gemini sandbox with `scripts/verify-sandbox.mjs --orders`;
`test/fixtures/gemini-sandbox/README.md` lists what was established and what was
not (fill events on the current WebSocket API, and the cancel reply's status
value).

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

## Sandbox and CCXT validation

The live sandbox BTC/USD response established a minimum amount of `0.00001` BTC,
correcting the simulator's earlier `0.0001` assumption. The complete public
metadata response is checked in under `test/fixtures/gemini-sandbox/`.

CCXT 4.5.92 is pinned as a development-only dependency. Tests exercise its real
signing, precision handling, unified order parsing, balance parsing, and fills.
Requests are restricted to the local exchange. Two explicit compatibility shims
are required for this version:

- Its private signer adds a redundant request body. The test transport removes
  that body while leaving the signed payload and signature untouched.
- Its detailed market parser interprets `contract_price_currency` as a derivative
  marker even when the live response says `product_type: spot`. The adapter omits
  that marker only when parsing a spot market. The raw public contract fixture
  still compares every field, including the marker.

The fake key now starts with `account-` because CCXT rejects other key formats.
It remains a fixed, obviously fake credential. An override selects a patched
version of CCXT's HTTP dependency. Unmodified independent bots are covered separately by the Freqtrade and
Hummingbot adapters.

For sandbox validation, use:

```sh
node scripts/verify-sandbox.mjs --key-file /private/path/key \
  --secret-file /private/path/secret --out runs/sandbox-validation [--orders]
```

The script only contacts Gemini's sandbox hosts and refuses redirects. Without
`--orders` it is read-only: heartbeat, balances, active orders, fills, and a
nonexistent client-ID lookup. With `--orders` it also places minimum-size BTC/USD
orders: two resting orders far below the market sharing one client ID (then
cancelled), one immediately filled IOC order, and one resting order each while
listening on the version 1 order events and the current WebSocket API (then
cancelled). Artifacts store field types and non-sensitive facts, not account
data. Use a sandbox account key with trading enabled and a time-based nonce.

## Multi-market external probes

The Freqtrade adapter groups scenario markets by quote asset, using one process
per group because Freqtrade has one stake currency per process. The exchange
provides additional fake REST API keys with independent nonce counters, all
sharing the same account and order store. The Hummingbot adapter configures one
connector with every pair and keeps strategy state per pair. Both adapters derive
positions from bot-reported executions rather than replacing them with exchange
balances. This preserves detection of lost or duplicate executions.

The built-in probes are deterministic entry strategies for connector testing,
not profitable trading strategies. Multiple processes share finite funds; fills
and reservations remain serialized by the exchange. None of this changes the
single-price synthetic matching model or introduces fees or production exchange
capacity claims.
