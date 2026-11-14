import { decimal } from "../../bots/shared/money.js";

/** Gemini candle timeframes and their lengths in milliseconds. */
export const timeframes = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1hr": 3_600_000,
  "6hr": 21_600_000,
  "1day": 86_400_000,
} as const;
export type Timeframe = keyof typeof timeframes;
export const isTimeframe = (value: string): value is Timeframe =>
  Object.hasOwn(timeframes, value);
/** Gemini candle row: [start ms, open, high, low, close, volume]. */
export type CandleRow = [number, number, number, number, number, number];
interface Minute {
  start: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
  volume: bigint;
}
const MINUTE = 60_000;
const number = (value: bigint): number => Number(decimal(value));

/**
 * Minute candles built from published prices. Time before the exchange started
 * is synthetic, flat at the starting price with zero volume.
 */
export class CandleStore {
  private minutes: Minute[] = [];
  constructor(
    readonly epoch: number,
    private startPrice: bigint,
  ) {}
  record(time: number, price: bigint, volume: bigint): void {
    const start = Math.floor(time / MINUTE) * MINUTE;
    const last = this.minutes.at(-1);
    if (last && last.start === start) {
      if (price > last.high) last.high = price;
      if (price < last.low) last.low = price;
      last.close = price;
      last.volume += volume;
      return;
    }
    const open = last ? last.close : this.startPrice;
    this.minutes.push({
      start,
      open,
      high: price > open ? price : open,
      low: price < open ? price : open,
      close: price,
      volume,
    });
  }
  /** Close price of the latest minute that starts before `time`. */
  private closeBefore(time: number): bigint {
    let low = 0,
      high = this.minutes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.minutes[mid]!.start < time) low = mid + 1;
      else high = mid;
    }
    return low ? this.minutes[low - 1]!.close : this.startPrice;
  }
  /** Rows newest first, as Gemini returns them. */
  series(timeframe: Timeframe, now: number, limit: number): CandleRow[] {
    const period = timeframes[timeframe];
    const latest = Math.floor(now / period) * period;
    const first = latest - (limit - 1) * period;
    const rows: CandleRow[] = [];
    let carry = this.closeBefore(first);
    let index = this.minutes.findIndex((m) => m.start >= first);
    if (index < 0) index = this.minutes.length;
    for (let start = first; start <= latest; start += period) {
      let open = carry,
        high = carry,
        low = carry,
        close = carry,
        volume = 0n,
        seen = false;
      while (
        index < this.minutes.length &&
        this.minutes[index]!.start < start + period
      ) {
        const m = this.minutes[index++]!;
        if (!seen) {
          open = m.open;
          high = m.high;
          low = m.low;
          seen = true;
        }
        if (m.high > high) high = m.high;
        if (m.low < low) low = m.low;
        close = m.close;
        volume += m.volume;
      }
      carry = close;
      rows.push([
        start,
        number(open),
        number(high),
        number(low),
        number(close),
        number(volume),
      ]);
    }
    return rows.reverse();
  }
  volumeSince(time: number): bigint {
    return this.minutes
      .filter((m) => m.start >= time)
      .reduce((sum, m) => sum + m.volume, 0n);
  }
}
