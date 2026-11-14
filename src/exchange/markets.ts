/**
 * Markets Faultline can simulate. Trading rules (minimum order size, amount and
 * price precision) and symbol details are as recorded from the Gemini sandbox;
 * see test/fixtures/gemini-sandbox/<symbol>.json. Default prices are round
 * values near recent sandbox prices.
 */
export interface MarketSpec {
  /** Lowercase Gemini symbol, for example `ethusd`. */
  symbol: string;
  /** Lowercase asset codes. */
  base: string;
  quote: string;
  /** Decimal places of an order amount (Gemini `tick_size`). */
  amountDecimals: number;
  /** Decimal places of a price (Gemini `quote_increment`). */
  priceDecimals: number;
  /** Minimum order amount in the base asset. */
  minOrder: string;
  defaultPrice: string;
  /** `/v1/symbols/details/<symbol>` as served by the sandbox. */
  details: Record<string, unknown>;
}
const details = (
  base: string,
  quote: string,
  tick: number,
  increment: number,
  min: string,
) => ({
  symbol: `${base}${quote}`.toUpperCase(),
  base_currency: base.toUpperCase(),
  quote_currency: quote.toUpperCase(),
  tick_size: tick,
  quote_increment: increment,
  min_order_size: min,
  status: "open",
  wrap_enabled: false,
  product_type: "spot",
  contract_type: "vanilla",
  contract_price_currency: quote.toUpperCase(),
});
const spec = (
  base: string,
  quote: string,
  amountDecimals: number,
  priceDecimals: number,
  minOrder: string,
  defaultPrice: string,
): MarketSpec => ({
  symbol: `${base}${quote}`,
  base,
  quote,
  amountDecimals,
  priceDecimals,
  minOrder,
  defaultPrice,
  details: details(
    base,
    quote,
    10 ** -amountDecimals,
    10 ** -priceDecimals,
    minOrder,
  ),
});
export const MARKETS: Readonly<Record<string, MarketSpec>> = {
  btcusd: spec("btc", "usd", 8, 2, "0.00001", "60000.00"),
  ethusd: spec("eth", "usd", 6, 2, "0.001", "3000.00"),
  solusd: spec("sol", "usd", 6, 3, "0.001", "150.000"),
  ethbtc: spec("eth", "btc", 6, 6, "0.001", "0.050000"),
};
export const marketSymbols = Object.keys(MARKETS) as [string, ...string[]];

export interface CurrencySpec {
  name: string;
  /** Display precision, as on Gemini's public currency list. */
  decimals: number;
  fiatSymbol: string;
  /** Default starting balance of the simulated account. */
  balance: string;
}
export const CURRENCIES: Readonly<Record<string, CurrencySpec>> = {
  btc: { name: "Bitcoin", decimals: 8, fiatSymbol: "", balance: "1" },
  usd: { name: "US Dollar", decimals: 2, fiatSymbol: "$", balance: "1000000" },
  eth: { name: "Ether", decimals: 6, fiatSymbol: "", balance: "10" },
  sol: { name: "Solana", decimals: 6, fiatSymbol: "", balance: "100" },
};
/** Assets traded by the given markets, in first-appearance order. */
export function assetsOf(symbols: readonly string[]): string[] {
  const assets: string[] = [];
  for (const symbol of symbols) {
    const market = MARKETS[symbol];
    if (!market) throw new Error(`Unknown market ${symbol}`);
    for (const asset of [market.base, market.quote])
      if (!assets.includes(asset)) assets.push(asset);
  }
  return assets;
}
/** Smallest step, in eight-decimal units, for a number of decimal places. */
export const step = (decimals: number): bigint => 10n ** BigInt(8 - decimals);
