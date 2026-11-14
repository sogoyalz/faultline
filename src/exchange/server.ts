import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import express, { type Request, type Response } from "express";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { units, decimal } from "../../bots/shared/money.js";
import { History } from "../history/index.js";
import { rng, Scheduler } from "../faults/index.js";
import { type Scenario } from "../scenario.js";
import { Ledger } from "./ledger.js";
import {
  Book,
  type ExchangeOrder,
  type FillDetail,
  type OrderEventType,
} from "./book.js";
import { CandleStore, isTimeframe, timeframes } from "./candles.js";
import { FastApi, type FastHost } from "./fast.js";
import { parseExact } from "./json.js";
import type { Fault } from "../scenario.js";

export const credentials = {
  apiKey: "account-faultline-test-key",
  apiSecret: "faultline-test-secret",
};
const SYMBOL = "btcusd";
/** Synthetic market trade printed on every tick. */
const PRINT_AMOUNT = 100000n;
const HEARTBEAT_MS = 5000;
const MAX_PRINTS = 500;
const orderEventTypes = [
  "initial",
  "accepted",
  "rejected",
  "booked",
  "fill",
  "cancelled",
  "cancel_rejected",
  "closed",
] as const;
interface OrderSubscriber {
  sequence: number;
  types: Set<string>;
  symbols: Set<string>;
}
interface MarketSubscriber {
  l2: boolean;
  candles: Set<keyof typeof timeframes>;
  /** Price of the last l2 level sent, so stale levels can be removed. */
  level?: bigint;
}
interface Print {
  tid: number;
  /** Wall-clock time shown to clients. */
  wall: number;
  price: bigint;
}
/** Public BTC/USD details, as recorded from the Gemini sandbox. */
const symbolDetails = {
  symbol: "BTCUSD",
  base_currency: "BTC",
  quote_currency: "USD",
  tick_size: 1e-8,
  quote_increment: 0.01,
  min_order_size: "0.00001",
  status: "open",
  wrap_enabled: false,
  product_type: "spot",
  contract_type: "vanilla",
  contract_price_currency: "USD",
};
const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};
const unsigned = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export class Exchange implements FastHost {
  time = 0;
  tickNumber = 0;
  currentIntent?: string;
  /** Wall-clock time of logical time zero. */
  readonly epoch = Date.now();
  private lastWall = this.epoch;
  readonly history = new History(() => this.time);
  readonly ledger = new Ledger();
  readonly book: Book;
  readonly candles: CandleStore;
  readonly scheduler: Scheduler;
  readonly server: Server;
  /** Version 1 per-symbol market data. */
  readonly streams: WebSocketServer;
  /** Version 2 subscription market data. */
  readonly marketStreams: WebSocketServer;
  /** Private order events. */
  readonly orderStreams: WebSocketServer;
  /** Current WebSocket API (`wss://ws.gemini.com`), served at the root path. */
  readonly fast: FastApi;
  readonly apiKey = credentials.apiKey;
  readonly apiSecret = credentials.apiSecret;
  private nonce = 0n;
  private requestNumber = 0;
  private freezeUntil = 0;
  private frozenPrice?: bigint;
  private dropEventsUntil = 0;
  private disconnected = false;
  private eventId = 0;
  private prints: Print[] = [];
  /** Wall-clock execution time by trade ID. */
  private tradeTimes = new Map<string, number>();
  private orderSubscribers = new Map<WebSocket, OrderSubscriber>();
  private marketSubscribers = new Map<WebSocket, MarketSubscriber>();
  private random: () => number;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private heartbeat?: ReturnType<typeof setInterval>;
  constructor(readonly scenario: Scenario) {
    this.book = new Book(
      this.ledger,
      this.history,
      units(scenario.market.start_price),
      units(scenario.market.liquidity),
    );
    this.book.onEvent = (type, order, detail) =>
      this.orderEvent(type, order, detail);
    this.candles = new CandleStore(
      this.epoch,
      units(scenario.market.start_price),
    );
    this.scheduler = new Scheduler(scenario.seed, scenario.faults);
    this.random = rng(scenario.seed);
    const app = express();
    this.server = createServer(app);
    const socketOptions = { noServer: true, maxPayload: 65536 };
    this.streams = new WebSocketServer(socketOptions);
    this.marketStreams = new WebSocketServer(socketOptions);
    this.orderStreams = new WebSocketServer(socketOptions);
    this.fast = new FastApi(this);
    this.server.on("upgrade", (req, socket, head) =>
      this.upgrade(req, socket, head),
    );
    this.streams.on("connection", (socket) => {
      socket.on("error", () => {});
      if (this.disconnected) socket.terminate();
      else this.sendPrice(socket);
    });
    this.marketStreams.on("connection", (socket) =>
      this.acceptMarketSubscriber(socket),
    );
    this.orderStreams.on("connection", (socket, req: IncomingMessage) =>
      this.acceptOrderSubscriber(socket, req),
    );
    const publicReply = (
      endpoint: string,
      res: Response,
      status: number,
      reply: unknown,
      recorded: unknown = reply,
    ) => {
      const request = this.history.add("request", { endpoint }, "in");
      this.history.add(
        "reply",
        { endpoint, request_seq: request.seq, status, reply: recorded },
        "out",
      );
      res.status(status).json(reply);
    };
    const invalidSymbol = (req: Request, res: Response): boolean => {
      if (String(req.params.symbol).toLowerCase() === SYMBOL) return false;
      publicReply(req.path, res, 400, {
        result: "error",
        reason: "InvalidSymbol",
        message: "Unknown symbol",
      });
      return true;
    };
    // Gemini's public site embeds market precision that clients such as CCXT
    // read: [pair, price decimals, quantity decimals, minimum quantity, ...].
    app.get("/", (req, res) => {
      const data = {
        tradingPairs: [["BTCUSD", 2, 8, "0.00001", 10, true]],
        currencies: [
          ["BTC", "Bitcoin", 0, 0, 0, 8, 8, ""],
          ["USD", "US Dollar", 0, 0, 0, 2, 2, "$"],
        ],
      };
      this.history.add("request", { endpoint: req.path }, "in");
      res
        .type("html")
        .send(
          `<!doctype html><html><body><script type="application/json" id="currencyData">${JSON.stringify(data)}</script></body></html>`,
        );
    });
    app.get("/v1/symbols", (req, res) =>
      publicReply(req.path, res, 200, [SYMBOL]),
    );
    app.get("/v1/symbols/details/all", (req, res) =>
      publicReply(req.path, res, 200, [symbolDetails]),
    );
    app.get("/v1/symbols/details/:symbol", (req, res) => {
      if (req.params.symbol !== SYMBOL) {
        publicReply(req.path, res, 404, {
          result: "error",
          reason: "InvalidSymbol",
          message: "Unknown symbol",
        });
        return;
      }
      publicReply(req.path, res, 200, symbolDetails);
    });
    app.get("/v1/pubticker/:symbol", (req, res) => {
      if (invalidSymbol(req, res)) return;
      const price = decimal(this.quotedPrice);
      const day = this.dayVolume();
      publicReply(req.path, res, 200, {
        bid: price,
        ask: price,
        last: price,
        volume: { BTC: day.btc, USD: day.usd, timestamp: this.wallTime() },
      });
      this.notePrice("rest_ticker");
    });
    app.get("/v2/ticker/:symbol", (req, res) => {
      if (invalidSymbol(req, res)) return;
      const hours = this.candles.series("1hr", this.wallTime(), 24);
      const price = decimal(this.quotedPrice);
      publicReply(req.path, res, 200, {
        symbol: "BTCUSD",
        open: String(hours.at(-1)![1]),
        high: String(Math.max(...hours.map((h) => h[2]))),
        low: String(Math.min(...hours.map((h) => h[3]))),
        close: price,
        changes: hours.map((h) => String(h[4])),
        bid: price,
        ask: price,
      });
      this.notePrice("rest_ticker");
    });
    app.get("/v1/pricefeed", (req, res) => {
      publicReply(req.path, res, 200, [
        {
          pair: "BTCUSD",
          price: decimal(this.quotedPrice),
          percentChange24h: "0.0000",
        },
      ]);
      this.notePrice("rest_pricefeed");
    });
    app.get("/v1/book/:symbol", (req, res) => {
      if (invalidSymbol(req, res)) return;
      const price = decimal(this.quotedPrice);
      const timestamp = String(Math.floor(this.wallTime() / 1000));
      const depth = this.depth();
      publicReply(req.path, res, 200, {
        bids: [{ price, amount: decimal(depth.bid), timestamp }],
        asks: [{ price, amount: decimal(depth.ask), timestamp }],
      });
      this.notePrice("rest_book");
    });
    app.get("/v1/trades/:symbol", (req, res) => {
      if (invalidSymbol(req, res)) return;
      const limit = Math.min(
        Math.max(Number(req.query.limit_trades ?? 50) || 50, 1),
        MAX_PRINTS,
      );
      let since = Number(req.query.timestamp ?? 0) || 0;
      if (since && since < 1e12) since *= 1000;
      const trades = this.prints
        .filter((p) => p.wall >= since)
        .slice(-limit)
        .reverse()
        .map((p) => ({
          timestamp: Math.floor(p.wall / 1000),
          timestampms: p.wall,
          tid: p.tid,
          price: decimal(p.price),
          amount: decimal(PRINT_AMOUNT),
          exchange: "gemini",
          type: "buy",
        }));
      publicReply(req.path, res, 200, trades, { trades: trades.length });
    });
    app.get("/v2/candles/:symbol/:timeframe", (req, res) => {
      if (invalidSymbol(req, res)) return;
      const timeframe = String(req.params.timeframe);
      if (!isTimeframe(timeframe)) {
        publicReply(req.path, res, 400, {
          result: "error",
          reason: "InvalidTimeframe",
          message: "Unsupported time frame",
        });
        return;
      }
      const rows = this.candles.series(timeframe, this.wallTime(), 1000);
      publicReply(req.path, res, 200, rows, {
        candles: rows.length,
        latest: rows[0],
      });
      this.notePrice("rest_candles");
    });
    app.post(
      /.*/,
      express.text({ type: () => true, limit: "64kb" }),
      (req, res) => {
        const endpoint = req.path;
        let payload: Record<string, unknown>;
        try {
          payload = this.authenticate(req, endpoint);
          // Clients such as CCXT repeat the request fields as a JSON body. The
          // signed payload is authoritative; a body may only repeat it.
          const raw = typeof req.body === "string" ? req.body.trim() : "";
          if (raw) {
            let body: unknown;
            try {
              body = parseExact(raw);
            } catch {
              throw new Error("InvalidBody");
            }
            if (
              !unsigned(body) ||
              Object.entries(body).some(
                ([key, value]) =>
                  JSON.stringify(value) !== JSON.stringify(payload[key]),
              )
            )
              throw new Error("InvalidBody");
          }
        } catch (error) {
          const reason =
            error instanceof Error ? error.message : "InvalidPayload";
          this.history.add("auth_rejected", { endpoint, reason });
          publicReply(endpoint, res, 400, {
            result: "error",
            reason,
            message: reason,
          });
          return;
        }
        this.privateRequest(endpoint, payload, req, res);
      },
    );
    app.use((req, res) => {
      publicReply(req.path, res, 404, {
        result: "error",
        reason: "EndpointNotFound",
        message: "Unsupported endpoint",
      });
    });
  }
  /** Verifies Gemini key, HMAC signature, endpoint, and nonce. */
  private authenticate(
    req: IncomingMessage,
    endpoint: string,
  ): Record<string, unknown> {
    const encoded = header(req, "X-GEMINI-PAYLOAD") ?? "";
    const signature = header(req, "X-GEMINI-SIGNATURE") ?? "";
    const expected = createHmac("sha384", credentials.apiSecret)
      .update(encoded)
      .digest();
    const supplied = Buffer.from(signature, "hex");
    if (
      !/^[a-fA-F0-9]{96}$/.test(signature) ||
      header(req, "X-GEMINI-APIKEY") !== credentials.apiKey ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      throw new Error("InvalidSignature");
    let payload: Record<string, unknown>;
    try {
      payload = z
        .record(z.string(), z.unknown())
        .parse(parseExact(Buffer.from(encoded, "base64").toString()));
    } catch {
      throw new Error("InvalidPayload");
    }
    if (payload.request !== endpoint) throw new Error("EndpointMismatch");
    // Nonces may be strings or numbers, in seconds or milliseconds; clients with
    // time-based keys send fractional seconds. Compare in nanosecond units.
    const raw = payload.nonce;
    const text =
      typeof raw === "number" && Number.isFinite(raw) && raw >= 0
        ? raw.toFixed(9)
        : typeof raw === "string"
          ? raw
          : "";
    if (!/^\d+(\.\d+)?$/.test(text)) throw new Error("InvalidNonce");
    const [whole = "0", fraction = ""] = text.split(".");
    const nonce =
      BigInt(whole) * 1_000_000_000n +
      BigInt(fraction.slice(0, 9).padEnd(9, "0"));
    if (nonce <= this.nonce) throw new Error("InvalidNonce");
    this.nonce = nonce;
    return payload;
  }
  private privateRequest(
    endpoint: string,
    payload: Record<string, unknown>,
    req: Request,
    res: Response,
  ): void {
    const incoming = this.history.add(
      "request",
      { endpoint, payload, intent_id: this.currentIntent },
      "in",
    );
    const fault =
      endpoint === "/v1/order/new" ? this.orderFault(incoming.seq) : undefined;
    let status = 200;
    let reply: unknown;
    if (fault?.type === "rate_limit") {
      status = 429;
      reply = {
        result: "error",
        reason: "RateLimit",
        message: "Scheduled rate limit",
      };
    } else {
      try {
        reply = this.route(endpoint, payload);
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "InvalidRequest";
        // As on the sandbox, an unknown order is HTTP 404.
        status = reason === "OrderNotFound" ? 404 : 400;
        reply = { result: "error", reason, message: reason };
      }
    }
    // A fault never turns a rejected order into an accepted one.
    if (status === 200 && fault?.type === "lost_ack") {
      this.history.add(
        "reply",
        {
          endpoint,
          request_seq: incoming.seq,
          reply: null,
          fault: "lost_ack",
        },
        "out",
      );
      req.socket.destroy();
      return;
    }
    if (status === 200 && fault?.type === "error_after_accept") {
      status = 503;
      reply = {
        result: "error",
        reason: "Maintenance",
        message: "Scheduled error after acceptance",
      };
    }
    const send = () => {
      this.history.add(
        "reply",
        { endpoint, request_seq: incoming.seq, status, reply },
        "out",
      );
      if (!res.destroyed) res.status(status).json(reply);
    };
    if (status === 200 && fault?.type === "late_ack" && "delay_ms" in fault) {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        send();
      }, fault.delay_ms);
      this.timers.add(timer);
    } else send();
  }
  /** Draws the fault for the next order request (REST or WebSocket). */
  orderFault(requestSeq: number): Fault | undefined {
    const fired = this.scheduler.request(++this.requestNumber);
    if (!fired) return undefined;
    this.history.add("fault", {
      type: fired.fault.type,
      index: fired.index,
      request: this.requestNumber,
      tick: this.tickNumber,
      request_seq: requestSeq,
    });
    return fired.fault;
  }
  later(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
  }
  get marketFrozen(): boolean {
    return this.frozen;
  }
  get streamsDisconnected(): boolean {
    return this.disconnected;
  }
  private route(path: string, p: Record<string, unknown>): unknown {
    switch (path) {
      case "/v1/order/new":
        return this.book.create(p, this.currentIntent);
      case "/v1/order/status":
        return this.book.status(p);
      case "/v1/order/cancel":
        return this.book.cancel(String(p.order_id));
      case "/v1/order/cancel/all":
      case "/v1/order/cancel/session": {
        const cancelled = this.book
          .active()
          .map((o) => this.book.cancel(o.order_id).order_id);
        return {
          result: "ok",
          details: {
            cancelledOrders: cancelled.map(Number),
            cancelRejects: [],
          },
        };
      }
      case "/v1/orders":
        return this.book.active();
      case "/v1/mytrades":
        if (p.symbol !== SYMBOL) throw new Error("InvalidSymbol");
        return this.book.trades.map((trade) => {
          const { intent_id: internal, ...t } = trade;
          void internal;
          const time = this.tradeTimes.get(String(t.tid)) ?? this.epoch;
          return {
            ...t,
            timestamp: Math.floor(time / 1000),
            timestampms: time,
          };
        });
      case "/v1/balances":
        return (["btc", "usd"] as const).map((asset) => ({
          currency: asset.toUpperCase(),
          type: "exchange",
          amount: decimal(this.ledger.balances[asset]),
          available: decimal(this.ledger.available(asset)),
          availableForWithdrawal: decimal(this.ledger.available(asset)),
        }));
      case "/v1/heartbeat":
        return { result: "ok" };
      default:
        throw new Error("EndpointNotFound");
    }
  }
  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => {});
    const refuse = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://exchange").pathname;
    } catch {
      refuse("400 Bad Request");
      return;
    }
    const accept = (server: WebSocketServer) =>
      server.handleUpgrade(req, socket, head, (ws) =>
        server.emit("connection", ws, req),
      );
    if (path === `/v1/marketdata/${SYMBOL}`) accept(this.streams);
    else if (path === "/v2/marketdata") accept(this.marketStreams);
    else if (path === "/v1/order/events") {
      try {
        this.authenticate(req, path);
      } catch (error) {
        this.history.add("auth_rejected", {
          endpoint: path,
          reason: error instanceof Error ? error.message : "InvalidPayload",
        });
        refuse("401 Unauthorized");
        return;
      }
      accept(this.orderStreams);
    } else if (path === "/") {
      try {
        this.fast.authenticate(req);
      } catch (error) {
        this.history.add("auth_rejected", {
          endpoint: "ws:/",
          reason: error instanceof Error ? error.message : "InvalidPayload",
        });
        refuse("401 Unauthorized");
        return;
      }
      accept(this.fast.server);
    } else refuse("404 Not Found");
  }
  private acceptOrderSubscriber(socket: WebSocket, req: IncomingMessage): void {
    socket.on("error", () => {});
    if (this.disconnected) {
      socket.terminate();
      return;
    }
    const query = new URL(req.url ?? "/", "http://exchange").searchParams;
    const types = query.getAll("eventTypeFilter");
    const symbols = query.getAll("symbolFilter").map((s) => s.toLowerCase());
    // The subscription acknowledgement is socket sequence zero.
    const subscriber: OrderSubscriber = {
      sequence: 1,
      types: new Set(types.length ? types : orderEventTypes),
      symbols: new Set(symbols),
    };
    this.orderSubscribers.set(socket, subscriber);
    socket.on("close", () => this.orderSubscribers.delete(socket));
    this.history.add("order_events_subscribed", {
      event_types: [...subscriber.types],
    });
    this.sendJson(socket, {
      type: "subscription_ack",
      accountId: 1,
      subscriptionId: `orderevents-websocket-${randomUUID()}`,
      symbolFilter: symbols,
      apiSessionFilter: [],
      eventTypeFilter: types,
    });
    const live = this.book.active();
    if (live.length && subscriber.types.has("initial"))
      this.sendJson(
        socket,
        live.map((order) => ({
          ...this.orderEventBody("initial", order),
          socket_sequence: subscriber.sequence++,
        })),
      );
    this.startHeartbeat();
  }
  private orderEventBody(
    type: string,
    order: ExchangeOrder,
  ): Record<string, unknown> {
    const now = this.wallTime();
    const behavior = order.options[0];
    return {
      type,
      order_id: order.order_id,
      event_id: String(++this.eventId),
      account_name: "primary",
      client_order_id: order.client_order_id,
      api_session: credentials.apiKey,
      symbol: order.symbol,
      side: order.side,
      order_type: order.type,
      timestamp: String(Math.floor(now / 1000)),
      timestampms: now,
      is_live: order.is_live,
      is_cancelled: order.is_cancelled,
      is_hidden: false,
      // The sandbox's accepted events carry no execution fields.
      ...(type === "accepted"
        ? {}
        : {
            avg_execution_price: order.avg_execution_price,
            executed_amount: order.executed_amount,
            remaining_amount: order.remaining_amount,
          }),
      original_amount: order.original_amount,
      price: order.price,
      ...(behavior ? { behavior } : {}),
    };
  }
  private orderEvent(
    type: OrderEventType,
    order: ExchangeOrder,
    detail?: { fill?: FillDetail; reason?: string },
  ): void {
    if (detail?.fill)
      this.tradeTimes.set(detail.fill.trade_id, this.wallTime());
    const event: Record<string, unknown> = {
      ...this.orderEventBody(type, order),
      ...(detail?.fill ? { fill: detail.fill } : {}),
      ...(detail?.reason ? { reason: detail.reason } : {}),
    };
    const dropped = this.tickNumber < this.dropEventsUntil;
    this.fast.orderEvent(type, order, detail, dropped);
    let delivered = 0;
    for (const [socket, subscriber] of this.orderSubscribers) {
      if (
        !subscriber.types.has(type) ||
        (subscriber.symbols.size && !subscriber.symbols.has(order.symbol))
      )
        continue;
      // A dropped event still consumes a sequence number, as a lost message would.
      const sequence = subscriber.sequence++;
      if (dropped || socket.readyState !== WebSocket.OPEN) continue;
      this.sendJson(socket, [{ ...event, socket_sequence: sequence }]);
      delivered++;
    }
    this.history.add(
      dropped ? "order_event_dropped" : "order_event",
      {
        type,
        order_id: order.order_id,
        event_id: event.event_id,
        delivered,
      },
      "out",
    );
  }
  private acceptMarketSubscriber(socket: WebSocket): void {
    socket.on("error", () => {});
    if (this.disconnected) {
      socket.terminate();
      return;
    }
    const subscriber: MarketSubscriber = { l2: false, candles: new Set() };
    this.marketSubscribers.set(socket, subscriber);
    socket.on("close", () => this.marketSubscribers.delete(socket));
    socket.on("message", (data) => {
      const request = z
        .object({
          type: z.literal("subscribe"),
          subscriptions: z
            .array(z.object({ name: z.string(), symbols: z.array(z.string()) }))
            .max(20),
        })
        .safeParse(
          (() => {
            try {
              return JSON.parse(data.toString());
            } catch {
              return undefined;
            }
          })(),
        );
      if (!request.success) {
        this.sendJson(socket, {
          result: "error",
          reason: "InvalidJson",
          message: "Expected a subscribe request",
        });
        return;
      }
      for (const { name, symbols } of request.data.subscriptions) {
        const timeframe = /^candles_(.+?)(?:_updates)?$/.exec(name)?.[1];
        const supported =
          name === "l2" || (timeframe !== undefined && isTimeframe(timeframe));
        if (
          !supported ||
          !symbols.length ||
          symbols.some((s) => s.toLowerCase() !== SYMBOL)
        ) {
          this.sendJson(socket, {
            result: "error",
            reason: supported ? "InvalidSymbol" : "InvalidSubscription",
            message: `Unsupported subscription ${name}`,
          });
          continue;
        }
        this.history.add("market_subscribed", { name });
        if (name === "l2") {
          subscriber.l2 = true;
          if (this.frozen) continue;
          const depth = this.depth();
          const price = this.quotedPrice;
          subscriber.level = price;
          this.sendJson(socket, {
            type: "l2_updates",
            symbol: "BTCUSD",
            changes: [
              ["buy", decimal(price), decimal(depth.bid)],
              ["sell", decimal(price), decimal(depth.ask)],
            ],
            trades: this.prints.slice(-50).map((p) => this.tradeMessage(p)),
            auction_events: [],
          });
          this.notePrice("v2_l2");
        } else if (timeframe && isTimeframe(timeframe)) {
          subscriber.candles.add(timeframe);
          if (this.frozen) continue;
          this.sendJson(socket, {
            type: `candles_${timeframe}_updates`,
            symbol: "BTCUSD",
            changes: this.candles.series(timeframe, this.wallTime(), 500),
          });
          this.notePrice("v2_candles");
        }
      }
    });
    this.startHeartbeat();
  }
  private tradeMessage(print: Print): Record<string, unknown> {
    return {
      type: "trade",
      symbol: "BTCUSD",
      event_id: print.tid,
      timestamp: print.wall,
      price: decimal(print.price),
      quantity: decimal(PRINT_AMOUNT),
      side: "buy",
    };
  }
  private publishMarket(print: Print): void {
    for (const [socket, subscriber] of this.marketSubscribers) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      let sent = false;
      if (subscriber.l2) {
        const depth = this.depth();
        const changes: [string, string, string][] = [];
        if (subscriber.level !== undefined && subscriber.level !== print.price)
          changes.push(
            ["buy", decimal(subscriber.level), "0"],
            ["sell", decimal(subscriber.level), "0"],
          );
        changes.push(
          ["buy", decimal(print.price), decimal(depth.bid)],
          ["sell", decimal(print.price), decimal(depth.ask)],
        );
        subscriber.level = print.price;
        this.sendJson(socket, {
          type: "l2_updates",
          symbol: "BTCUSD",
          changes,
        });
        this.sendJson(socket, this.tradeMessage(print));
        sent = true;
      }
      for (const timeframe of subscriber.candles) {
        this.sendJson(socket, {
          type: `candles_${timeframe}_updates`,
          symbol: "BTCUSD",
          changes: this.candles.series(timeframe, this.wallTime(), 1),
        });
        sent = true;
      }
      if (sent)
        this.history.add(
          "price",
          { price: decimal(print.price), tick: this.tickNumber, channel: "v2" },
          "out",
        );
    }
  }
  private startHeartbeat(): void {
    if (this.heartbeat) return;
    let sequence = 0;
    this.heartbeat = setInterval(() => {
      const now = this.wallTime();
      sequence++;
      for (const [socket, subscriber] of this.orderSubscribers)
        this.sendJson(socket, {
          type: "heartbeat",
          timestampms: now,
          sequence,
          trace_id: randomUUID().replaceAll("-", ""),
          socket_sequence: subscriber.sequence++,
        });
      for (const socket of this.marketSubscribers.keys())
        this.sendJson(socket, { type: "heartbeat", timestamp: now });
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }
  private sendJson(socket: WebSocket, message: unknown): void {
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify(message));
  }
  private get frozen(): boolean {
    return this.tickNumber < this.freezeUntil;
  }
  /** Price shown by market data; it stops moving while prices are frozen. */
  get quotedPrice(): bigint {
    return this.frozen && this.frozenPrice !== undefined
      ? this.frozenPrice
      : this.book.price;
  }
  /**
   * Timestamp shown to clients. Bots compare exchange timestamps with their own
   * clock (for example, to find fills since an order was placed), so this never
   * runs behind real time, even when logical time is paused. It also never goes
   * backward.
   */
  wallTime(): number {
    this.lastWall = Math.max(this.lastWall, Date.now(), this.epoch + this.time);
    return this.lastWall;
  }
  /** Fresh market data was delivered; frozen data does not count. */
  private notePrice(channel: string): void {
    if (this.frozen) return;
    this.history.add(
      "price",
      { price: decimal(this.book.price), tick: this.tickNumber, channel },
      "out",
    );
  }
  /** Executable size at the quoted price, limited by counterparty funds. */
  depth(): { bid: bigint; ask: bigint } {
    const liquidity = units(this.scenario.market.liquidity);
    const price = this.quotedPrice;
    const affordable = (this.ledger.counterparty.usd * 100000000n) / price;
    return {
      bid: affordable < liquidity ? affordable : liquidity,
      ask:
        this.ledger.counterparty.btc < liquidity
          ? this.ledger.counterparty.btc
          : liquidity,
    };
  }
  private dayVolume(): { btc: string; usd: string } {
    const btc = this.candles.volumeSince(this.wallTime() - timeframes["1day"]);
    return {
      btc: decimal(btc),
      usd: decimal((btc * this.quotedPrice) / 100000000n),
    };
  }
  async start(
    port = 0,
    host = "127.0.0.1",
  ): Promise<{
    restUrl: string;
    wsUrl: string;
    apiKey: string;
    apiSecret: string;
  }> {
    this.server.listen(port, host);
    await once(this.server, "listening");
    const address = this.server.address();
    if (!address || typeof address === "string")
      throw new Error("No listening address");
    const hostname = host.includes(":") ? `[${host}]` : host;
    return {
      restUrl: `http://${hostname}:${address.port}`,
      wsUrl: `ws://${hostname}:${address.port}/v1/marketdata/${SYMBOL}`,
      ...credentials,
    };
  }
  beginIntent(number: number, id: string, attributed = true): void {
    this.currentIntent = attributed ? id : undefined;
    this.history.add(attributed ? "intent" : "workload_step", { id });
    for (const fired of this.scheduler.streams(number)) {
      this.history.add("fault", {
        type: fired.fault.type,
        index: fired.index,
        tick: this.tickNumber,
        intent: number,
      });
      if (fired.fault.type === "frozen_prices" && "for_ticks" in fired.fault) {
        if (!this.frozen) this.frozenPrice = this.book.price;
        this.freezeUntil = this.tickNumber + fired.fault.for_ticks;
      }
      if (
        fired.fault.type === "dropped_order_events" &&
        "for_ticks" in fired.fault
      )
        this.dropEventsUntil = this.tickNumber + fired.fault.for_ticks;
      if (fired.fault.type === "silent_disconnect") {
        this.disconnected = true;
        for (const server of [
          this.streams,
          this.marketStreams,
          this.orderStreams,
        ])
          for (const socket of server.clients) socket.terminate();
        this.fast.disconnect();
      }
    }
  }
  tick(): void {
    this.tickNumber++;
    this.time += this.scenario.tick_ms;
    const move = this.random() < 0.5 ? -1n : 1n;
    const candidate =
      this.book.price + move * units(this.scenario.market.price_step);
    this.book.tick(candidate > 0n ? candidate : 1000000n);
    if (this.frozen) return;
    const print: Print = {
      tid: this.tickNumber,
      wall: this.wallTime(),
      price: this.book.price,
    };
    this.prints.push(print);
    if (this.prints.length > MAX_PRINTS) this.prints.shift();
    this.candles.record(print.wall, this.book.price, PRINT_AMOUNT);
    if (this.disconnected) return;
    for (const socket of this.streams.clients) this.sendPrice(socket);
    this.publishMarket(print);
    this.fast.tick({
      tid: print.tid,
      price: print.price,
      amount: PRINT_AMOUNT,
    });
  }
  private sendPrice(socket: WebSocket): void {
    if (socket.readyState !== WebSocket.OPEN || this.frozen) return;
    const message = {
      type: "update",
      eventId: this.tickNumber,
      socket_sequence: this.tickNumber,
      events: [
        {
          type: "trade",
          tid: this.tickNumber,
          price: decimal(this.book.price),
          amount: decimal(PRINT_AMOUNT),
          makerSide: "ask",
        },
      ],
    };
    socket.send(JSON.stringify(message));
    this.history.add(
      "price",
      { price: decimal(this.book.price), tick: this.tickNumber },
      "out",
    );
  }
  endFaults(): void {
    this.scheduler.enabled = false;
    this.freezeUntil = 0;
    this.frozenPrice = undefined;
    this.dropEventsUntil = 0;
    this.disconnected = false;
    this.currentIntent = undefined;
    this.history.add("faults_stopped");
  }
  async stop(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const server of [
      this.streams,
      this.marketStreams,
      this.orderStreams,
    ]) {
      for (const socket of server.clients) socket.terminate();
      server.close();
    }
    this.fast.close();
    this.server.closeAllConnections();
    if (this.server.listening)
      await new Promise<void>((resolve, reject) =>
        this.server.close((error) => (error ? reject(error) : resolve())),
      );
  }
}
