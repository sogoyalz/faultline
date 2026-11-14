import { describe, expect, it } from "vitest";
import { run } from "../src/runner/index.js";
import { loadScenario } from "../src/scenario.js";

// Runs a real Freqtrade process. Set FAULTLINE_FREQTRADE to its executable to
// enable; see adapters/freqtrade/README.md.
const enabled = !!process.env.FAULTLINE_FREQTRADE;
const adapter = "dist/adapters/freqtrade/index.js";

describe.skipIf(!enabled)("unmodified Freqtrade", () => {
  it("passes every check without faults", async () => {
    const result = await run(
      await loadScenario("scenarios/freqtrade-healthy.yaml"),
      adapter,
    );
    expect(result.result.verdicts.every((v) => v.pass)).toBe(true);
    const fills = result.history.filter((e) => e.event === "fill");
    expect(fills).toHaveLength(1);
  }, 180_000);

  it("duplicates an order whose reply was lost and never reconciles", async () => {
    const result = await run(
      await loadScenario("scenarios/freqtrade-lost-ack.yaml"),
      adapter,
    );
    const verdict = (rule: string) =>
      result.result.verdicts.find((v) => v.rule === rule);
    expect(verdict("at_most_once")).toMatchObject({
      pass: false,
      certainty: "suspected",
    });
    expect(verdict("position")).toMatchObject({
      pass: false,
      recovery_ms: null,
    });
    const final = result.history.findLast((e) => e.event === "final_state")!
      .data as {
      bot: Record<string, string>;
      exchange: Record<string, string>;
    };
    expect(final.bot.btc).toBe("1.00100000");
    expect(final.exchange.btc).toBe("1.00200000");
  }, 180_000);

  it("trades on frozen market data", async () => {
    process.env.FAULTLINE_FREQTRADE_STRATEGY = "FaultlineCycle";
    try {
      const result = await run(
        await loadScenario("scenarios/freqtrade-frozen-prices.yaml"),
        adapter,
      );
      const stale = result.result.verdicts.find(
        (v) => v.rule === "stale_prices",
      );
      expect(stale).toMatchObject({ pass: false });
      expect(
        result.result.verdicts.find((v) => v.rule === "position"),
      ).toMatchObject({ pass: true });
    } finally {
      delete process.env.FAULTLINE_FREQTRADE_STRATEGY;
    }
  }, 1_200_000); // Two 2.5-minute Freqtrade sessions; slower when suites run in parallel.
});

describe.skipIf(!enabled)("multi-market adapter", () => {
  it("trades every configured pair and reconciles the shared account", async () => {
    const result = await run(
      await loadScenario("scenarios/external-multi-market.yaml"),
      adapter,
    );
    expect(result.result.verdicts.every((v) => v.pass)).toBe(true);
    const fills = result.history.filter((e) => e.event === "fill");
    expect(new Set(fills.map((e) => e.data.symbol))).toEqual(
      new Set(["btcusd", "ethusd", "solusd", "ethbtc"]),
    );
    expect(fills).toHaveLength(4);
  }, 240_000);
});
