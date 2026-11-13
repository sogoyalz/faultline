/** BTC and USD balances use eight decimal places; no floating point arithmetic. */
export function units(value: string): bigint {
  if (!/^\d+(\.\d{1,8})?$/.test(value))
    throw new Error(`Invalid decimal: ${value}`);
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * 100000000n + BigInt(fraction.padEnd(8, "0"));
}
export function decimal(value: bigint): string {
  const sign = value < 0n ? "-" : "";
  const magnitude = value < 0n ? -value : value;
  return `${sign}${magnitude / 100000000n}.${(magnitude % 100000000n).toString().padStart(8, "0")}`;
}
