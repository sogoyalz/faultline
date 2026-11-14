import { decimal } from "../../bots/shared/money.js";
import type { History } from "../history/index.js";
import type { MarketSettings } from "../scenario.js";
import { Book, type OrderStore } from "./book.js";
import { CandleStore, timeframes } from "./candles.js";
import type { Ledger } from "./ledger.js";
import { MARKETS, step, type MarketSpec } from "./markets.js";

/** Synthetic market trade printed on every tick, as a base amount. */
export const PRINT_AMOUNT = 100000n;
export const MAX_PRINTS = 500;
export interface Print {
  tid: number;
  /** Wall-clock time shown to clients. */
  wall: number;
  price: bigint;
}

/** One simulated market: its rules, book, candles, recent prints, and freeze. */
export class Market {
  readonly spec: MarketSpec;
  readonly book: Book;
  readonly candles: CandleStore;
  readonly prints: Print[] = [];
  readonly liquidity: bigint;
  readonly priceStep: bigint;
  private freezeUntil = 0;
  private frozenPrice?: bigint;
  constructor(
    settings: MarketSettings,
    private ledger: Ledger,
    history: History,
    store: OrderStore,
    epoch: number,
    private tickNumber: () => number,
  ) {
    const spec = MARKETS[settings.symbol];
    if (!spec) throw new Error(`Unknown market ${settings.symbol}`);
    this.spec = spec;
    this.liquidity = settings.liquidity;
    this.priceStep = settings.priceStep;
    this.book = new Book(
      ledger,
      history,
      settings.startPrice,
      settings.liquidity,
      spec,
      store,
    );
    this.candles = new CandleStore(epoch, settings.startPrice);
  }
  get symbol(): string {
    return this.spec.symbol;
  }
  /** Gemini's uppercase symbol, for example `ETHUSD`. */
  get upper(): string {
    return this.spec.symbol.toUpperCase();
  }
  get frozen(): boolean {
    return this.tickNumber() < this.freezeUntil;
  }
  /** Price shown by market data; it stops moving while prices are frozen. */
  get quotedPrice(): bigint {
    return this.frozen && this.frozenPrice !== undefined
      ? this.frozenPrice
      : this.book.price;
  }
  freeze(untilTick: number): void {
    if (!this.frozen) this.frozenPrice = this.book.price;
    this.freezeUntil = untilTick;
  }
  unfreeze(): void {
    this.freezeUntil = 0;
    this.frozenPrice = undefined;
  }
  /** Moves the price one step up or down and matches resting orders. */
  move(random: number): void {
    const direction = random < 0.5 ? -1n : 1n;
    const floor = step(this.spec.priceDecimals);
    const candidate = this.book.price + direction * this.priceStep;
    this.book.tick(candidate >= floor ? candidate : floor);
  }
  record(print: Print): void {
    this.prints.push(print);
    if (this.prints.length > MAX_PRINTS) this.prints.shift();
    this.candles.record(print.wall, print.price, PRINT_AMOUNT);
  }
  /** Executable size at the quoted price, limited by counterparty funds. */
  depth(): { bid: bigint; ask: bigint } {
    const price = this.quotedPrice;
    const affordable =
      (this.ledger.counterparty[this.spec.quote]! * 100000000n) / price;
    const available = this.ledger.counterparty[this.spec.base]!;
    return {
      bid: affordable < this.liquidity ? affordable : this.liquidity,
      ask: available < this.liquidity ? available : this.liquidity,
    };
  }
  /** Traded volume of the last day, keyed by uppercase asset. */
  dayVolume(now: number): Record<string, string> {
    const base = this.candles.volumeSince(now - timeframes["1day"]);
    return {
      [this.spec.base.toUpperCase()]: decimal(base),
      [this.spec.quote.toUpperCase()]: decimal(
        (base * this.quotedPrice) / 100000000n,
      ),
    };
  }
}
