import type { Intent } from "../../adapters/types.js";
import { SampleBot, MarketUnavailableError } from "../shared/base.js";
import { ApiError, type Order } from "../shared/client.js";

export class UncertainOrderError extends Error {}
/** One submission per intent, then bounded status reconciliation. */
export class CarefulBot extends SampleBot {
  private intents = new Map<
    string,
    { signature: string; submitted: boolean; complete: boolean }
  >();
  protected async execute(intent: Intent): Promise<void> {
    const signature = JSON.stringify([
      intent.symbol ?? "btcusd",
      intent.side,
      intent.amount,
    ]);
    let state = this.intents.get(intent.id);
    if (state && state.signature !== signature)
      throw new Error("Intent ID reused with different fields");
    if (state?.complete) return;
    if (!state) {
      state = { signature, submitted: false, complete: false };
      this.intents.set(intent.id, state);
    }
    if (!state.submitted) {
      if (!this.fresh(intent.symbol ?? "btcusd"))
        throw new MarketUnavailableError(
          "Price stream is stale or disconnected",
        );
      const fields = this.fields(intent, intent.id);
      state.submitted = true;
      try {
        const order = await this.client.order(fields);
        if (this.accept(intent, order)) {
          state.complete = true;
          return;
        }
      } catch (error) {
        // A 429 explicitly rejects this attempt. Other errors remain uncertain.
        if (error instanceof ApiError && error.status === 429) {
          state.submitted = false;
          await this.pause();
          throw error;
        }
      }
    }
    for (let i = 0; i < this.options.attempts; i++) {
      await this.pause();
      try {
        const order = await this.client.status(intent.id);
        if (this.accept(intent, order)) {
          state.complete = true;
          return;
        }
      } catch {
        /* Even not-found can mean delayed visibility. Never resubmit. */
      }
    }
    throw new UncertainOrderError(
      `Intent ${intent.id} unresolved; submission blocked until reconciliation succeeds`,
    );
  }
  private accept(intent: Intent, order: Order): boolean {
    if (
      order.client_order_id !== intent.id ||
      order.side !== intent.side ||
      order.symbol !== (intent.symbol ?? "btcusd")
    )
      throw new Error("Order identity mismatch");
    this.record(order);
    return !order.is_live;
  }
}
