/**
 * Gemini's current WebSocket API (production host wss://ws.gemini.com), served at
 * the exchange root. One connection carries JSON requests of the form
 * {id, method, params} and stream messages:
 *
 * - Public streams: `<symbol>@trade`, `<symbol>@depth` for every market.
 * - Account streams: `orders@account`, `balances@account` (authenticated).
 * - Order entry: `order.place`, `order.cancel`, `order.cancel_all` (authenticated).
 *
 * Authentication happens in the handshake: X-GEMINI-APIKEY, X-GEMINI-NONCE (epoch
 * seconds), X-GEMINI-PAYLOAD (base64 of the nonce), and X-GEMINI-SIGNATURE (hex
 * HMAC-SHA384 of the payload). Event times are nanoseconds.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { decimal, units } from "../../bots/shared/money.js";
import type { History } from "../history/index.js";
import type { Fault } from "../scenario.js";
import type {
  Book,
  ExchangeOrder,
  FillDetail,
  OrderEventType,
} from "./book.js";
import type { Ledger } from "./ledger.js";
import type { Market } from "./market.js";
import { parseExact } from "./json.js";

/** What the WebSocket API needs from the exchange. */
export interface FastHost {
  readonly history: History;
  /** Any market's book; order lookups and cancels span all markets. */
  readonly book: Book;
  readonly ledger: Ledger;
  readonly markets: readonly Market[];
  readonly currentIntent?: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly streamsDisconnected: boolean;
  wallTime(): number;
  market(symbol: string): Market | undefined;
  /** Routes an order to its market's book. */
  placeOrder(payload: Record<string, unknown>): ExchangeOrder;
  /** Draws the next order-request fault, recording it against the request. */
  orderFault(requestSeq: number): Fault | undefined;
  later(ms: number, run: () => void): void;
}
interface Connection {
  authenticated: boolean;
  snapshot: boolean;
  streams: Set<string>;
}
interface DepthState {
  depthId: number;
  firstId: number;
  level?: bigint;
}
const ACCOUNT_STREAMS = new Set(["orders@account", "balances@account"]);
const ZERO = "0.00000000";
const NOT_FOUND = "Invalid parameters - order not found or already filled";
const requestSchema = z.object({
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.unknown().optional(),
});
const placeSchema = z.object({
  symbol: z.string(),
  side: z.enum(["BUY", "SELL"]),
  type: z.literal("LIMIT"),
  timeInForce: z.enum(["GTC", "IOC"]).default("GTC"),
  price: z.string(),
  quantity: z.string(),
  clientOrderId: z.string().optional(),
});
const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

export class FastApi {
  readonly server = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  private connections = new Map<WebSocket, Connection>();
  private authenticated = new WeakSet<IncomingMessage>();
  /** Depth update IDs and last level, per market. */
  private depthStates = new Map<string, DepthState>();
  constructor(private host: FastHost) {
    this.server.on("connection", (socket, req: IncomingMessage) =>
      this.accept(socket, req),
    );
  }
  /**
   * Checks handshake credentials. Returns false when none were sent (public
   * use); throws when credentials are present but invalid.
   */
  authenticate(req: IncomingMessage): boolean {
    const key = header(req, "X-GEMINI-APIKEY");
    if (key === undefined) return false;
    const nonce = header(req, "X-GEMINI-NONCE") ?? "";
    const payload = header(req, "X-GEMINI-PAYLOAD") ?? "";
    const signature = header(req, "X-GEMINI-SIGNATURE") ?? "";
    const expected = createHmac("sha384", this.host.apiSecret)
      .update(payload)
      .digest();
    const supplied = Buffer.from(signature, "hex");
    if (
      key !== this.host.apiKey ||
      !/^[a-fA-F0-9]{96}$/.test(signature) ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      throw new Error("InvalidSignature");
    if (payload !== Buffer.from(nonce).toString("base64"))
      throw new Error("InvalidPayload");
    // Time-based nonce: epoch seconds within 30 seconds of the exchange clock.
    if (
      !/^\d+$/.test(nonce) ||
      Math.abs(Number(nonce) - this.host.wallTime() / 1000) > 30
    )
      throw new Error("InvalidNonce");
    this.authenticated.add(req);
    return true;
  }
  private accept(socket: WebSocket, req: IncomingMessage): void {
    socket.on("error", () => {});
    if (this.host.streamsDisconnected) {
      socket.terminate();
      return;
    }
    const snapshot = Number(
      new URL(req.url ?? "/", "http://exchange").searchParams.get("snapshot") ??
        0,
    );
    const connection: Connection = {
      authenticated: this.authenticated.has(req),
      snapshot: snapshot !== 0 && Number.isFinite(snapshot),
      streams: new Set(),
    };
    this.connections.set(socket, connection);
    this.host.history.add("fast_connected", {
      authenticated: connection.authenticated,
    });
    socket.on("close", () => this.connections.delete(socket));
    socket.on("message", (data) => this.handle(socket, connection, data));
  }
  private send(socket: WebSocket, message: Record<string, unknown>): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    // Nanosecond timestamps exceed double precision, so they are written as
    // exact integers rather than through a JavaScript number.
    socket.send(
      JSON.stringify(message, (_key, value: unknown) =>
        typeof value === "bigint"
          ? (JSON as JSON & { rawJSON(text: string): unknown }).rawJSON(
              value.toString(),
            )
          : value,
      ),
    );
  }
  private nanos(): bigint {
    return BigInt(this.host.wallTime()) * 1_000_000n;
  }
  /** An integer written as exact JSON digits, as Gemini sends order IDs. */
  private integer(digits: string): bigint {
    return BigInt(digits);
  }
  private handle(
    socket: WebSocket,
    connection: Connection,
    data: unknown,
  ): void {
    let parsed: z.infer<typeof requestSchema>;
    try {
      parsed = requestSchema.parse(parseExact(String(data)));
    } catch {
      this.send(socket, {
        id: null,
        status: 400,
        error: { code: -1013, msg: "Invalid parameters" },
      });
      return;
    }
    const { id, method, params } = parsed;
    const ok = (result: unknown = {}) =>
      this.send(socket, { id, status: 200, result });
    const fail = (status: number, code: number, msg: string) =>
      this.send(socket, { id, status, error: { code, msg } });
    const needsAuth = () => {
      if (connection.authenticated) return false;
      fail(401, -1002, "Authentication required");
      return true;
    };
    switch (method) {
      case "ping":
        return ok({});
      case "time":
        return ok(this.host.wallTime());
      case "list_subscriptions":
        return ok([...connection.streams]);
      case "subscribe":
      case "unsubscribe": {
        const streams = z.array(z.string()).safeParse(params);
        if (!streams.success) return fail(400, -1013, "Invalid parameters");
        const names = streams.data.map((s) => s.toLowerCase());
        const unknown = names.find(
          (s) => !this.publicStream(s) && !ACCOUNT_STREAMS.has(s),
        );
        if (unknown) return fail(400, -1013, `Unsupported stream ${unknown}`);
        if (names.some((s) => ACCOUNT_STREAMS.has(s)) && needsAuth()) return;
        for (const name of names)
          if (method === "subscribe") connection.streams.add(name);
          else connection.streams.delete(name);
        this.host.history.add("fast_subscription", { method, streams: names });
        // The sandbox acknowledges subscriptions without a result field.
        this.send(socket, { id, status: 200 });
        if (method === "subscribe" && connection.snapshot)
          for (const name of names) {
            const market = this.publicStream(name);
            if (!name.endsWith("@depth") || !market || market.frozen) continue;
            this.send(socket, this.depthMessage(market, true));
            this.notePrice(market);
          }
        return;
      }
      case "order.place":
        if (needsAuth()) return;
        return this.place(socket, id, params);
      case "order.cancel": {
        if (needsAuth()) return;
        const orderId = z
          .object({ orderId: z.union([z.string(), z.number()]) })
          .safeParse(params);
        const order = orderId.success
          ? this.host.book.orders.get(String(orderId.data.orderId))
          : undefined;
        this.host.history.add(
          "request",
          {
            endpoint: "ws:order.cancel",
            payload: params ?? null,
          },
          "in",
        );
        if (!order) return fail(400, -1013, NOT_FOUND);
        // The sandbox also answers 200 when the order is already cancelled.
        const cancelled = this.host.book.cancel(order.reply.order_id);
        return ok({
          orderId: cancelled.order_id,
          symbol: cancelled.symbol.toUpperCase(),
          status: cancelled.is_cancelled ? "CANCELED" : "FILLED",
        });
      }
      case "order.cancel_all":
        if (needsAuth()) return;
        for (const order of this.host.book.active())
          this.host.book.cancel(order.order_id);
        return ok({});
      default:
        return fail(400, -1020, "Unsupported operation");
    }
  }
  private place(socket: WebSocket, id: string | number, params: unknown): void {
    const incoming = this.host.history.add(
      "request",
      {
        endpoint: "ws:order.place",
        payload: params ?? null,
        intent_id: this.host.currentIntent,
      },
      "in",
    );
    const fault = this.host.orderFault(incoming.seq);
    const respond = (message: Record<string, unknown>) => {
      this.host.history.add(
        "reply",
        {
          endpoint: "ws:order.place",
          request_seq: incoming.seq,
          ...JSON.parse(
            JSON.stringify(message, (_key, value: unknown) =>
              typeof value === "bigint" ? value.toString() : value,
            ),
          ),
        },
        "out",
      );
      this.send(socket, { id, ...message });
    };
    if (fault?.type === "rate_limit") {
      respond({
        status: 429,
        error: { code: -1003, msg: "Rate limit exceeded" },
      });
      return;
    }
    const request = placeSchema.safeParse(params);
    let rejection: string | undefined;
    let placed: ExchangeOrder | undefined;
    if (!request.success) rejection = "InvalidOrder";
    else {
      const p = request.data;
      try {
        placed = this.host.placeOrder({
          ...(p.clientOrderId ? { client_order_id: p.clientOrderId } : {}),
          symbol: p.symbol.toLowerCase(),
          side: p.side.toLowerCase(),
          amount: p.quantity,
          price: p.price,
          type: "exchange limit",
          options: p.timeInForce === "IOC" ? ["immediate-or-cancel"] : [],
        });
      } catch (error) {
        rejection = error instanceof Error ? error.message : "InvalidOrder";
      }
    }
    // A fault never turns a rejected order into an accepted one.
    if (rejection) {
      respond({
        status: 400,
        error: { code: -2010, msg: `Order rejected: ${rejection}` },
      });
      return;
    }
    if (fault?.type === "lost_ack") {
      this.host.history.add(
        "reply",
        {
          endpoint: "ws:order.place",
          request_seq: incoming.seq,
          reply: null,
          fault: "lost_ack",
        },
        "out",
      );
      return;
    }
    if (fault?.type === "error_after_accept") {
      respond({
        status: 500,
        error: { code: -1000, msg: "Internal server error" },
      });
      return;
    }
    // Acknowledgement fields as observed on the sandbox.
    const order = placed!;
    const result = {
      symbol: order.symbol.toUpperCase(),
      orderId: order.order_id,
      transactTime: this.nanos(),
      price: order.price,
      status: order.is_live
        ? "OPEN"
        : order.is_cancelled
          ? "CANCELED"
          : "FILLED",
      type: "LIMIT",
      side: order.side.toUpperCase(),
    };
    if (fault?.type === "late_ack" && "delay_ms" in fault) {
      this.host.later(fault.delay_ms, () => respond({ status: 200, result }));
      return;
    }
    respond({ status: 200, result });
  }
  /** The market of a public stream name such as `ethusd@depth`. */
  private publicStream(name: string): Market | undefined {
    const match = /^([a-z]+)@(trade|depth)$/.exec(name);
    return match ? this.host.market(match[1]!) : undefined;
  }
  private depthState(market: Market): DepthState {
    let state = this.depthStates.get(market.symbol);
    if (!state) {
      state = { depthId: 0, firstId: 0 };
      this.depthStates.set(market.symbol, state);
    }
    return state;
  }
  private depthMessage(
    market: Market,
    snapshot: boolean,
  ): Record<string, unknown> {
    const state = this.depthState(market);
    const price = market.quotedPrice;
    const depth = market.depth();
    const bids: [string, string][] = [];
    const asks: [string, string][] = [];
    if (!snapshot && state.level !== undefined && state.level !== price) {
      bids.push([decimal(state.level), ZERO]);
      asks.push([decimal(state.level), ZERO]);
    }
    bids.push([decimal(price), decimal(depth.bid)]);
    asks.push([decimal(price), decimal(depth.ask)]);
    if (!snapshot) state.level = price;
    else state.level ??= price;
    return {
      e: "depthUpdate",
      E: this.nanos(),
      s: market.symbol,
      U: state.firstId,
      u: state.depthId,
      b: bids,
      a: asks,
    };
  }
  private notePrice(market: Market): void {
    this.host.history.add(
      "price",
      {
        symbol: market.symbol,
        price: decimal(market.quotedPrice),
        channel: "fast",
      },
      "out",
    );
  }
  /** Publishes one market tick to that market's public stream subscribers. */
  tick(
    market: Market,
    trade: { tid: number; price: bigint; amount: bigint },
  ): void {
    const depthSubscribers = [...this.connections].filter(([, c]) =>
      c.streams.has(`${market.symbol}@depth`),
    );
    const tradeSubscribers = [...this.connections].filter(([, c]) =>
      c.streams.has(`${market.symbol}@trade`),
    );
    if (depthSubscribers.length) {
      // As on the sandbox, each update's first ID repeats the previous update's
      // last ID. Every update goes to every depth subscriber of the market.
      const state = this.depthState(market);
      state.firstId = state.depthId;
      state.depthId++;
      const message = this.depthMessage(market, false);
      for (const [socket] of depthSubscribers) this.send(socket, message);
    }
    const time = this.nanos();
    for (const [socket] of tradeSubscribers)
      this.send(socket, {
        E: time,
        T: time,
        s: market.symbol,
        t: trade.tid,
        p: decimal(trade.price),
        q: decimal(trade.amount),
        m: false,
      });
    if (depthSubscribers.length || tradeSubscribers.length)
      this.notePrice(market);
  }
  /** Publishes an order lifecycle change to `orders@account` subscribers. */
  orderEvent(
    type: OrderEventType,
    order: ExchangeOrder,
    detail: { fill?: FillDetail; reason?: string } | undefined,
    dropped: boolean,
  ): void {
    const status = {
      accepted: "NEW",
      booked: "OPEN",
      fill:
        order.is_live || units(order.remaining_amount) > 0n
          ? "PARTIALLY_FILLED"
          : "FILLED",
      cancelled: "CANCELED",
      closed: undefined,
    }[type];
    const time = this.nanos();
    const fill = detail?.fill;
    const event = status && {
      e: "orderUpdate",
      E: time,
      T: time,
      s: order.symbol,
      i: this.integer(order.order_id),
      // Opaque order alias, present on sandbox events.
      h: `fl-${order.order_id}`,
      ...(order.client_order_id ? { c: order.client_order_id } : {}),
      S: order.side.toUpperCase(),
      o: "LIMIT",
      X: status,
      p: order.price,
      q: order.original_amount,
      z: order.remaining_amount,
      // New and open events carry no execution fields. Z is the last execution
      // on fills and the cumulative executed amount on cancellation.
      ...(type === "fill" || type === "cancelled"
        ? {
            Z: fill ? fill.amount : order.executed_amount,
            a: order.avg_execution_price,
          }
        : {}),
      ...(fill
        ? { L: fill.price, t: Number(fill.trade_id), n: fill.fee, m: false }
        : {}),
      ...(detail?.reason ? { r: detail.reason } : {}),
    };
    for (const [socket, connection] of this.connections) {
      if (event && !dropped && connection.streams.has("orders@account"))
        this.send(socket, event);
      if (type !== "closed" && connection.streams.has("balances@account"))
        this.send(socket, this.balances());
    }
  }
  private balances(): Record<string, unknown> {
    const time = this.nanos();
    return {
      e: "balanceUpdate",
      E: time,
      u: time,
      B: this.host.ledger.assets.map((asset) => ({
        a: asset.toUpperCase(),
        f: decimal(this.host.ledger.available(asset)),
        c: decimal(this.host.ledger.balances[asset]!),
      })),
    };
  }
  disconnect(): void {
    for (const socket of this.server.clients) socket.terminate();
  }
  close(): void {
    this.disconnect();
    this.server.close();
  }
}
