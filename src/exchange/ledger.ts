import { decimal } from "../../bots/shared/money.js";
export type Asset = "btc" | "usd";
export class Ledger {
  readonly balances: Record<Asset, bigint>;
  readonly counterparty: Record<Asset, bigint> = {
    btc: 100000000000000n,
    usd: 1000000000000000000n,
  };
  readonly reserved: Record<Asset, bigint> = { btc: 0n, usd: 0n };
  constructor(btc = 100000000n, usd = 100000000000000n) {
    this.balances = { btc, usd };
  }
  available(asset: Asset): bigint {
    return this.balances[asset] - this.reserved[asset];
  }
  reserve(asset: Asset, value: bigint): void {
    if (value < 0n || value > this.available(asset))
      throw new Error("InsufficientFunds");
    this.reserved[asset] += value;
  }
  release(asset: Asset, value: bigint): void {
    if (value < 0n || value > this.reserved[asset])
      throw new Error("InvalidReservation");
    this.reserved[asset] -= value;
  }
  fill(side: "buy" | "sell", amount: bigint, price: bigint): void {
    const quote = (amount * price) / 100000000n;
    const btc = side === "buy" ? amount : -amount;
    const usd = side === "buy" ? -quote : quote;
    if (
      amount <= 0n ||
      price <= 0n ||
      this.balances.btc + btc < 0n ||
      this.balances.usd + usd < 0n ||
      this.counterparty.btc - btc < 0n ||
      this.counterparty.usd - usd < 0n
    )
      throw new Error("InsufficientFunds");
    this.balances.btc += btc;
    this.balances.usd += usd;
    this.counterparty.btc -= btc;
    this.counterparty.usd -= usd;
  }
  position(): Record<Asset, string> {
    return { btc: decimal(this.balances.btc), usd: decimal(this.balances.usd) };
  }
}
