import { createHmac } from "node:crypto";
import { z } from "zod";
import type { BotEnvironment } from "../../adapters/types.js";

export const orderSchema = z.object({
  order_id: z.union([z.string(), z.number()]).transform(String),
  client_order_id: z.string(),
  symbol: z.literal("btcusd"),
  side: z.enum(["buy", "sell"]),
  executed_amount: z.string(),
  avg_execution_price: z.string(),
  is_live: z.boolean(),
});
export type Order = z.infer<typeof orderSchema>;
export class ExchangeTransportError extends Error {}
export class ApiError extends Error {
  constructor(
    public status: number,
    public reason: string,
  ) {
    super(`${status}: ${reason}`);
  }
}
export function safeUrl(raw: string, protocols: string[]): URL {
  const url = new URL(raw);
  if (
    !protocols.includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hostname.toLowerCase().includes("gemini.com")
  ) {
    throw new Error(
      "Sample bots require a test exchange URL (Gemini hosts are forbidden)",
    );
  }
  return url;
}
export class GeminiClient {
  private nonce = 0n;
  constructor(
    private env: BotEnvironment,
    private timeoutMs: number,
  ) {
    safeUrl(env.restUrl, ["http:", "https:"]);
  }
  async post(
    path: string,
    fields: Record<string, unknown> = {},
  ): Promise<unknown> {
    const payload = Buffer.from(
      JSON.stringify({
        ...fields,
        request: path,
        nonce: (++this.nonce).toString(),
      }),
    ).toString("base64");
    let response: Response;
    let body: unknown;
    try {
      response = await fetch(new URL(path, this.env.restUrl), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          "X-GEMINI-APIKEY": this.env.apiKey,
          "X-GEMINI-PAYLOAD": payload,
          "X-GEMINI-SIGNATURE": createHmac("sha384", this.env.apiSecret)
            .update(payload)
            .digest("hex"),
        },
      });
      body = await response.json();
    } catch (error) {
      throw new ExchangeTransportError("Exchange response unavailable", {
        cause: error,
      });
    }
    if (!response.ok) {
      const error = z.object({ reason: z.string() }).safeParse(body);
      throw new ApiError(
        response.status,
        error.success ? error.data.reason : "UnknownError",
      );
    }
    return body;
  }
  async order(fields: Record<string, unknown>): Promise<Order> {
    return orderSchema.parse(await this.post("/v1/order/new", fields));
  }
  /**
   * Gemini's documentation shows one object; the sandbox returns an array when
   * the lookup is by client order ID. Both are accepted.
   */
  async status(id: string): Promise<Order> {
    const body = await this.post("/v1/order/status", { client_order_id: id });
    const rows = Array.isArray(body) ? body : [body];
    const row = rows.find(
      (r) => r && typeof r === "object" && r.client_order_id === id,
    );
    if (!row) throw new ApiError(404, "OrderNotFound");
    return orderSchema.parse(row);
  }
}
