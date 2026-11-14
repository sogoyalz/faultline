import { decimal } from "../../bots/shared/money.js";
/** Lowercase asset code, for example `btc` or `usd`. */
export type Asset = string;
const COUNTERPARTY = 1_000_000_000_000_000_000n;
/**
 * One account and a synthetic counterparty. All amounts are integers with eight
 * decimal places; trades are conserved between the two.
 */
export class Ledger {
  readonly balances: Record<Asset, bigint>;
  readonly counterparty: Record<Asset, bigint> = {};
  readonly reserved: Record<Asset, bigint> = {};
  constructor(
    balances: Record<Asset, bigint> = {
      btc: 100000000n,
      usd: 100000000000000n,
    },
  ) {
    this.balances = { ...balances };
    for (const asset of Object.keys(this.balances)) {
      this.counterparty[asset] = COUNTERPARTY;
      this.reserved[asset] = 0n;
    }
  }
  get assets(): Asset[] {
    return Object.keys(this.balances);
  }
  private known(asset: Asset): void {
    if (!(asset in this.balances)) throw new Error(`UnknownAsset ${asset}`);
  }
  available(asset: Asset): bigint {
    this.known(asset);
    return this.balances[asset]! - this.reserved[asset]!;
  }
  reserve(asset: Asset, value: bigint): void {
    if (value < 0n || value > this.available(asset))
      throw new Error("InsufficientFunds");
    this.reserved[asset]! += value;
  }
  release(asset: Asset, value: bigint): void {
    this.known(asset);
    if (value < 0n || value > this.reserved[asset]!)
      throw new Error("InvalidReservation");
    this.reserved[asset]! -= value;
  }
  /** Executes a trade of `amount` base at `price` quote per base unit. */
  fill(
    side: "buy" | "sell",
    amount: bigint,
    price: bigint,
    base: Asset = "btc",
    quote: Asset = "usd",
  ): void {
    this.known(base);
    this.known(quote);
    const value = (amount * price) / 100000000n;
    const baseChange = side === "buy" ? amount : -amount;
    const quoteChange = side === "buy" ? -value : value;
    if (
      amount <= 0n ||
      price <= 0n ||
      this.balances[base]! + baseChange < 0n ||
      this.balances[quote]! + quoteChange < 0n ||
      this.counterparty[base]! - baseChange < 0n ||
      this.counterparty[quote]! - quoteChange < 0n
    )
      throw new Error("InsufficientFunds");
    this.balances[base]! += baseChange;
    this.balances[quote]! += quoteChange;
    this.counterparty[base]! -= baseChange;
    this.counterparty[quote]! -= quoteChange;
  }
  position(): Record<Asset, string> {
    return Object.fromEntries(
      Object.entries(this.balances).map(([asset, value]) => [
        asset,
        decimal(value),
      ]),
    );
  }
}
