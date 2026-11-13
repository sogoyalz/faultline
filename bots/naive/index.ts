import type { Intent } from "../../adapters/types.js";
import { SampleBot } from "../shared/base.js";
/** Deliberately broken control: blind retries, new IDs, and no freshness gate. */
export class NaiveBot extends SampleBot {
  private attempt = 0;
  protected async execute(intent: Intent): Promise<void> {
    for (let i = 0; i < this.options.attempts; i++) {
      try {
        this.record(
          await this.client.order(
            this.fields(intent, `${intent.id}-${++this.attempt}`),
          ),
        );
        return;
      } catch (error) {
        if (i === this.options.attempts - 1) throw error;
        await this.pause();
      }
    }
  }
}
