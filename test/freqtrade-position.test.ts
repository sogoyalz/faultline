import { afterEach, expect, it, vi } from "vitest";
import { FreqtradeAdapter } from "../adapters/freqtrade/index.js";

afterEach(() => vi.restoreAllMocks());

it("does not count a trade twice when it closes between API snapshots", async () => {
  const trade = {
    trade_id: 1,
    orders: [
      {
        ft_order_side: "buy",
        filled: 0.001,
        safe_price: 60000,
        is_open: false,
      },
    ],
  };
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json([trade]))
    .mockResolvedValueOnce(Response.json({ trades: [trade] }));
  // Starting balances are zero until start(); isolate the accounting delta here.
  expect(await new FreqtradeAdapter().position()).toEqual({
    btc: "0.00100000",
    usd: "-60.00000000",
  });
});

it("rejects truncated closed-trade history instead of reporting incomplete holdings", async () => {
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(
      Response.json({
        trades: Array.from({ length: 500 }, (_, trade_id) => ({
          trade_id,
          orders: [],
        })),
      }),
    );
  await expect(new FreqtradeAdapter().position()).rejects.toThrow(
    "500-record limit",
  );
});
