// Infrastructure fixture, not an independently developed trading strategy.
import { GeminiClient } from "../../dist/bots/shared/client.js";
export function createBot() {
  let client;
  let work;
  return {
    async start(env) {
      client = new GeminiClient(env, 200);
      work = (async () => {
        const fields = {
          symbol: "btcusd",
          side: "buy",
          amount: "0.001",
          price: "60000",
          type: "exchange limit",
          options: ["immediate-or-cancel"],
        };
        try {
          await client.order({ ...fields, client_order_id: "first" });
        } catch {
          await client.order({ ...fields, client_order_id: "retry" });
        }
      })();
      // Attach rejection handling immediately; quiesce propagates failures.
      work.catch(() => {});
    },
    async quiesce() {
      await work;
    },
    async position() {
      const rows = await client.post("/v1/balances");
      return Object.fromEntries(
        rows.map((row) => [row.currency.toLowerCase(), row.amount]),
      );
    },
    async stop() {
      await work;
    },
  };
}
