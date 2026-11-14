# Building and releasing

Faultline is a local test harness. Version 0.3.0 extends both external adapters to multiple markets; it is not
certification that a trading strategy is safe for real funds. The simplified
matching model and adapter limits in [design.md](design.md) still apply.

## Validate a checkout

Use Node.js 22 or newer (CI uses 24):

```sh
npm ci
npm run typecheck
npm run lint
npm run format:check
npm test
npm audit --audit-level=moderate
npm pack --pack-destination /tmp
```

`npm pack` builds and creates `faultline-0.3.0.tgz`. Its explicit file list
includes the compiled runtime, Python probe sources, scenarios, documentation,
and license. It excludes tests, credentials, local environments, and run output.
The package is private to prevent accidental registry publication.

Install the archive in a separate directory, then run its executable:

```sh
npm install /tmp/faultline-0.3.0.tgz
npx faultline --version
npx faultline run node_modules/faultline/scenarios/multi-market.yaml --bot careful
```

Outputs default to a fresh directory under `runs/`. The multi-market scenario
should pass all checks with no intent errors. The market-outage scenario should
pass with the careful bot while reporting rejected stale-market intents.

## Release procedure

1. Update `package.json`, `package-lock.json`, and the changelog together. The CLI
   reads its version from the installed package metadata.
2. Run the checks above and review the changes and archive contents.
3. Push the reviewed commit, then create and push a matching `v0.3.0` tag.
4. The Release workflow verifies that the tag matches the package version, runs
   the checks, and uploads the archive as a workflow artifact. It does not
   publish to a registry or automatically create a public release.
5. Download the validated artifact and attach it to a release when ready.

Third-party probe tests require separately installed Freqtrade or Hummingbot.
They are skipped in the standard suite unless their documented environment
variables are set. Both bundled probes support all four configured markets; custom adapters receive
the symbols through `BotEnvironment.symbols`. CI and tagged release builds run
the real integrations with Freqtrade 2026.10 and Hummingbot 20260922.
