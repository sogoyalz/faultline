# Changelog

## 0.3.0 — 2026-11-13

- Extend Freqtrade and Hummingbot probes to all four simulated markets.
- Run separate Freqtrade quote-currency groups with independent nonce sessions
  sharing the account; combine trade-derived holdings across processes.
- Track Hummingbot fills and in-flight orders per pair using decimal strings.
- Paginate Freqtrade history and account for reported execution costs.
- Separate price-stream startup deadlines from injected order deadlines.
- Gate release packaging on pinned real-bot integrations in CI.
- Install pinned external bots with uv in CI so Hummingbot's transitive
  dependency set resolves the same way as the documented local setup.

## 0.2.0 — 2026-11-13

- Simulate BTC/USD, ETH/USD, SOL/USD, and ETH/BTC together with independent
  order books, candles, streams, price movements, and market rules.
- Share balances and reservations across markets, with globally unique order
  IDs and market-filtered trade history.
- Rotate sample-bot intents through selected markets and reconcile holdings in
  every asset, including non-dollar quote currencies.
- Freeze one market independently and check price freshness per symbol.
- Accept existing single-market scenarios and saved histories.
- Reject unsupported markets in the bundled BTC/USD external-bot probes before
  starting a process.
- Add multi-market examples, regression coverage, a versioned distribution
  archive, and tag-triggered release validation.

## 0.1.0

Initial local exchange, sample bots, fault injection, correctness checks,
reports, replay, shrinking, and external-bot probes.
