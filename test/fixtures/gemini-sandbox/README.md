# Gemini sandbox public fixture

`btcusd.json` is the unmodified JSON response captured from
`https://api.sandbox.gemini.com/v1/symbols/details/btcusd` on 2026-11-13.
HTTP status: 200. No credentials were used and the response contains no account data.

The contract test compares all recorded fields to Faultline's public response.
This fixture validates symbol metadata only; it does not validate authenticated
order behavior. CCXT interoperability tests are local integration tests, not
recordings from a real exchange.
