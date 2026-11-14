# Changelog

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
