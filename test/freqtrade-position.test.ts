import { afterEach, expect, it, vi } from "vitest";
import { FreqtradeWorker } from "../adapters/freqtrade/index.js";

import { MARKETS } from "../src/exchange/markets.js";

afterEach(() => vi.restoreAllMocks());

it("does not count a trade twice when it closes between API snapshots", async () => {
  const trade = {
    trade_id: 1,
    pair: "BTC/USD",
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
    .mockResolvedValueOnce(
      Response.json({ trades: [trade], total_trades: 1, offset: 0 }),
    );
  // Starting balances are zero until start(); isolate the accounting delta here.
  expect(await new FreqtradeWorker([MARKETS.btcusd!]).position()).toEqual({
    btc: 100000n,
    usd: -6000000000n,
  });
});

it("paginates closed trades and rejects incomplete pages", async () => {
  const page = Array.from({ length: 500 }, (_, trade_id) => ({
    trade_id,
    pair: "BTC/USD",
    orders: [],
  }));
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(
      Response.json({ trades: page, total_trades: 501, offset: 0 }),
    )
    .mockResolvedValueOnce(
      Response.json({
        trades: [{ trade_id: 500, pair: "BTC/USD", orders: [] }],
        total_trades: 501,
        offset: 500,
      }),
    );
  expect(await new FreqtradeWorker([MARKETS.btcusd!]).position()).toEqual({});
  expect(fetch.mock.calls[2]![0]).toContain("offset=500");
  fetch
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(
      Response.json({ trades: [], total_trades: 501, offset: 0 }),
    );
  await expect(
    new FreqtradeWorker([MARKETS.btcusd!]).position(),
  ).rejects.toThrow("Incomplete");
});

it("accounts for the reported execution cost in each pair's quote asset", async () => {
  const trade = {
    trade_id: 1,
    pair: "ETH/BTC",
    orders: [
      {
        ft_order_side: "buy",
        filled: 0.001,
        safe_price: 0.05,
        cost: 0.000049,
        is_open: false,
      },
    ],
  };
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json([trade]))
    .mockResolvedValueOnce(
      Response.json({ trades: [], total_trades: 0, offset: 0 }),
    );
  expect(await new FreqtradeWorker([MARKETS.ethbtc!]).position()).toEqual({
    eth: 100000n,
    btc: -4900n,
  });
});
