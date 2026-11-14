# Gemini sandbox public fixture

`btcusd.json` is the unmodified JSON response captured from
`https://api.sandbox.gemini.com/v1/symbols/details/btcusd` on 2026-11-13.
HTTP status: 200. No credentials were used and the response contains no account data.

The contract test compares all recorded fields to Faultline's public response.
This fixture validates symbol metadata only; it does not validate authenticated
order behavior. CCXT interoperability tests are local integration tests, not
recordings from a real exchange.

## Authenticated contracts

`contracts.json` was captured with `scripts/verify-sandbox.mjs --orders` against
the sandbox on 2026-11-13 (UTC). It records only field types and non-sensitive
facts (HTTP statuses, reasons, event types, status values, update IDs); no
balances, order IDs, amounts, or credentials. The script placed minimum-size
BTC/USD orders and cancelled every order it left open.

What it established, and how Faultline now matches it:

- A repeated `client_order_id` on two live orders is accepted as two orders.
- `/v1/order/status` by `client_order_id` returns an array (one row, even when
  two orders share the client ID). The documentation example shows an object.
- An unknown order on status or cancel is HTTP 404 `OrderNotFound`.
- Order IDs have 17 digits, beyond exact JavaScript numbers; the current
  WebSocket API sends them as JSON numbers in `orderUpdate.i`.
- A fully filled IOC order replies with `is_live: false, is_cancelled: false`.
- Version 1 order events: `subscription_ack`, `initial`, `accepted` (without
  execution fields), `booked`, and heartbeats with `socket_sequence`.
- Current WebSocket API: the handshake headers work as documented; subscribe is
  acknowledged with `status: 200` and no `result`; `order.place` replies with
  `symbol`, `orderId`, `transactTime`, `price`, `status` (`OPEN` for a resting
  order), `type`, and `side`; `order.cancel` replies with `orderId`, `symbol`,
  and `status`, and answers 200 again for an already cancelled order;
  `orderUpdate` carries `h` and no execution fields on `NEW`; event times are
  19-digit nanoseconds; with `?snapshot=-1` the first `depthUpdate` is the full
  book, and each later update's `U` equals the previous update's `u`.

Not established: the value of `status` in an `order.cancel` reply, which rejects
Gemini uses for repeated client IDs (if any), and fill events on the current
WebSocket API (the test order rested and was cancelled).

The `ethusd.json`, `solusd.json`, and `ethbtc.json` fixtures record public
symbol details obtained on 2026-11-13. These establish market metadata only,
not private order or fill behavior for those pairs.
