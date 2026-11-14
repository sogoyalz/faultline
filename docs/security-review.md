# Correctness and security review

Review date: 2026-11-13, version 0.1.0 (before multi-market support). Scope: local source, tests, npm dependency tree,
published main-branch history, and GitHub CI status.

## Assessment

Faultline works as a local correctness checker for the implemented BTC/USD
simulation. It is not a complete exchange emulator or a certification that a bot
is safe to trade real funds. Passing checks establishes only the specified rules
for the observed run, within the simulator and adapter assumptions.

## Issues fixed

- Saved-run replay and shrinking previously imported adapter paths taken directly
  from result metadata. External adapters now require explicit selection with
  `--bot`; built-in adapters remain directly replayable.
- JUnit output could overwrite an existing file. Existing paths are rejected
  before execution and exclusive creation prevents overwrite races and following
  an existing destination symlink.
- WebSocket serialization treated client strings resembling an internal numeric
  marker as numbers. Exact numeric values now use typed integers; opaque request
  and client order IDs remain strings.
- Missing child executables appeared alive after a spawn error, delaying failure
  until the startup timeout. Failed starts are now immediately marked dead.
- The sample-bot URL guard checked raw text, allowing percent-encoded exchange
  hostnames through. It now checks the parsed, normalized hostname.
- Freqtrade position snapshots could count a trade twice when it moved from open
  to closed between API calls. Records are now deduplicated by trade ID. A full
  500-record closed-trade page fails explicitly instead of silently calculating
  holdings from potentially truncated data.
- A development dependency contained the minimatch denial-of-service advisory
  GHSA-g3hv-75wg-m249. The dependency override selects a patched version. The
  reported eight moderate findings were dependency paths to this one advisory.

CI now has read-only repository permissions, a 15-minute timeout, and an npm audit
step failing on moderate-or-higher advisories. Local Python environment directories
are excluded from version control.

## Validation

- Type checking, lint, formatting, build, and the local automated suite.
- Regression coverage for saved-run code execution, file overwrite, opaque IDs,
  failed process startup, encoded hostnames, and Freqtrade position snapshots.
- Existing tests exercise request authentication and nonce rejection, input
  validation, report escaping, ledger conservation, injected faults, replay,
  shrinking, CCXT interoperability, and 200 seeded careful-bot schedules.
- `npm audit`: zero known vulnerabilities after the dependency change. This is
  advisory-based coverage, not proof that dependencies contain no defects.
- A local 1,000-intent careful-bot run: approximately 3.05 seconds, 10,007 history
  entries, approximately 37 MiB JavaScript heap at completion, all three checks
  passed, zero intent errors. This single observation is not a latency guarantee
  or a peak-memory measurement.
- Scanned all six commits reachable from the published main branch for common
  private-key and access-token patterns: no matches. This does not detect every
  possible credential format. The repository is private.
- The previously published GitHub CI run passed, including container build and
  smoke test. Local container revalidation was unavailable because the Docker
  daemon was stopped.
- Six external integration tests were skipped because the Freqtrade and
  Hummingbot executable settings were not configured. Historical integration
  results are documented separately; they were not re-established by this review.
- No real exchange orders were placed during this review.

## Remaining boundaries and next improvements

1. External adapters execute trusted code with the invoking account's permissions.
   There is no process sandbox or universal deadline for arbitrary adapter methods.
   Process isolation and enforced lifecycle deadlines would strengthen this boundary.
2. The exchange uses public fake credentials and is intended for local trusted
   clients. Binding it to a public interface does not make it a secure service.
   It has bounded request payloads but no comprehensive connection quotas or
   history-retention budget.
3. Histories, orders, and report contents grow in memory. Very large workloads
   require streaming persistence, report pagination, and explicit resource budgets.
4. Freqtrade needs paginated, consistent position snapshots for long runs beyond
   its current 500 closed-trade guard. Two API reads are still not an atomic
   snapshot. External connectors and their dependencies need their own audits.
5. Autonomous duplicate detection compares execution counts with a control run;
   it remains a suspected finding rather than proof of duplicated strategy intent.
   Price freshness is based on simulator delivery history, not proof that a
   strategy consumed a particular quote.
6. Saved evidence is validated structurally but is not signed or tamper-proof.
   A modified history cannot establish independent truth about an earlier run.
7. The market model has one symbol and simplified liquidity and execution. Fees,
   multiple markets, broader strategy coverage, and the unverified live-protocol
   cases listed in the sandbox fixture README remain future work.
8. Configure a reproducible external-integration CI job and validate containers
   and Python connector dependencies regularly. Do not infer those results from
   the fast local suite.
