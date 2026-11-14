import { describe, expect, it } from "vitest";
import { run } from "../src/runner/index.js";
import { loadScenario } from "../src/scenario.js";

// Runs Hummingbot's Gemini connector. Set FAULTLINE_HUMMINGBOT_PYTHON to a Python
// with Hummingbot installed to enable; see adapters/hummingbot/README.md.
const enabled = !!process.env.FAULTLINE_HUMMINGBOT_PYTHON;
const adapter = "dist/adapters/hummingbot/index.js";
const verdicts = async (name: string) => {
  const result = await run(
    await loadScenario(`scenarios/hummingbot-${name}.yaml`),
    adapter,
  );
  return Object.fromEntries(result.result.verdicts.map((v) => [v.rule, v]));
};

describe.skipIf(!enabled)("Hummingbot Gemini connector", () => {
  it("passes every check without faults", async () => {
    const v = await verdicts("healthy");
    expect(Object.values(v).every((x) => x.pass)).toBe(true);
  }, 180_000);

  it("recovers a lost websocket reply by client order ID", async () => {
    const v = await verdicts("lost-ack");
    expect(Object.values(v).every((x) => x.pass)).toBe(true);
  }, 180_000);

  it("resends an order after an error reply and knowingly holds double", async () => {
    const v = await verdicts("error-after-accept");
    expect(v.at_most_once).toMatchObject({ pass: false });
    // Hummingbot tracks both fills, so its holdings still agree.
    expect(v.position).toMatchObject({ pass: true });
  }, 180_000);
});
