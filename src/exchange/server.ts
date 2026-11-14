import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import express, { type Request, type Response } from "express";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { decimal } from "../../bots/shared/money.js";
import { History } from "../history/index.js";
import { rng, Scheduler } from "../faults/index.js";
import {
  marketSettings,
  startingBalances,
  type Fault,
  type Scenario,
} from "../scenario.js";
import { Ledger } from "./ledger.js";
import {
  Book,
  OrderStore,
  type ExchangeOrder,
  type FillDetail,
  type OrderEventType,
} from "./book.js";
import { isTimeframe, type CandleStore } from "./candles.js";
import { FastApi, type FastHost } from "./fast.js";
import { parseExact } from "./json.js";
import { CURRENCIES } from "./markets.js";
import { Market, MAX_PRINTS, PRINT_AMOUNT, type Print } from "./market.js";

export const credentials = {
  apiKey: "account-faultline-test-key",
  apiSecret: "faultline-test-secret",
};
const HEARTBEAT_MS = 5000;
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
  /** Symbols with an l2 subscription. */
  l2: Set<string>;
  /** `${symbol}:${timeframe}` candle subscriptions. */
  candles: Set<string>;
  /** Price of the last l2 level sent per symbol, so stale levels are removed. */
  levels: Map<string, bigint>;
}
export interface ExchangeEnvironment {
  restUrl: string;
  /** Version 1 market data of the first market. */
  wsUrl: string;
  apiKey: string;
  apiSecret: string;
  /** Lowercase symbols of every simulated market. */
  symbols: string[];
  sessions: Record<string, { apiKey: string; apiSecret: string }>;
}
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
  readonly ledger: Ledger;
  readonly store = new OrderStore();
  /** Simulated markets, in scenario order; the first is the primary market. */
  readonly markets: Market[];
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
  private nonces = new Map<string, bigint>();
  private requestNumber = 0;
  private printId = 0;
  private dropEventsUntil = 0;
  private disconnected = false;
  private eventId = 0;
  /** Wall-clock execution time by trade ID. */
  private tradeTimes = new Map<string, number>();
  private streamSymbols = new Map<WebSocket, string>();
  private orderSubscribers = new Map<WebSocket, OrderSubscriber>();
  private marketSubscribers = new Map<WebSocket, MarketSubscriber>();
  private random: () => number;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private heartbeat?: ReturnType<typeof setInterval>;
  constructor(readonly scenario: Scenario) {
    this.ledger = new Ledger(startingBalances(scenario));
    this.markets = marketSettings(scenario).map(
      (settings) =>
        new Market(
          settings,
          this.ledger,
          this.history,
          this.store,
          this.epoch,
          () => this.tickNumber,
        ),
    );
    for (const market of this.markets)
      market.book.onEvent = (type, order, detail) =>
        this.orderEvent(type, order, detail);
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
    this.streams.on("connection", (socket, req: IncomingMessage) => {
      socket.on("error", () => {});
      const symbol = /^\/v1\/marketdata\/([a-z]+)$/.exec(
        new URL(req.url ?? "/", "http://exchange").pathname,
      )?.[1];
      const market = symbol ? this.market(symbol) : undefined;
      if (this.disconnected || !market) {
        socket.terminate();
        return;
      }
      this.streamSymbols.set(socket, market.symbol);
      socket.on("close", () => this.streamSymbols.delete(socket));
      this.sendPrice(socket, market);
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
    /** The market named in the path, or an InvalidSymbol reply. */
    const marketOf = (
      req: Request,
      res: Response,
      status = 400,
    ): Market | undefined => {
      const market = this.market(String(req.params.symbol));
      if (!market)
        publicReply(req.path, res, status, {
          result: "error",
          reason: "InvalidSymbol",
          message: "Unknown symbol",
        });
      return market;
    };
    // Gemini's public site embeds market precision that clients such as CCXT
    // read: [pair, price decimals, quantity decimals, minimum quantity, ...].
    app.get("/", (req, res) => {
      const data = {
        tradingPairs: this.markets.map((m) => [
          m.upper,
          m.spec.priceDecimals,
          m.spec.amountDecimals,
          m.spec.minOrder,
          10,
          true,
        ]),
        currencies: this.ledger.assets.map((asset) => {
          const currency = CURRENCIES[asset]!;
          return [
            asset.toUpperCase(),
            currency.name,
            0,
            0,
            0,
            currency.decimals,
            currency.decimals,
            currency.fiatSymbol,
          ];
        }),
      };
      this.history.add("request", { endpoint: req.path }, "in");
      res
        .type("html")
        .send(
          `<!doctype html><html><body><script type="application/json" id="currencyData">${JSON.stringify(data)}</script></body></html>`,
        );
    });
    app.get("/v1/symbols", (req, res) =>
      publicReply(
        req.path,
        res,
        200,
        this.markets.map((m) => m.symbol),
      ),
    );
    app.get("/v1/symbols/details/all", (req, res) =>
      publicReply(
        req.path,
        res,
        200,
        this.markets.map((m) => m.spec.details),
      ),
    );
    app.get("/v1/symbols/details/:symbol", (req, res) => {
      const market = marketOf(req, res, 404);
      if (market) publicReply(req.path, res, 200, market.spec.details);
    });
    app.get("/v1/pubticker/:symbol", (req, res) => {
      const market = marketOf(req, res);
      if (!market) return;
      const price = decimal(market.quotedPrice);
      publicReply(req.path, res, 200, {
        bid: price,
        ask: price,
        last: price,
        volume: {
          ...market.dayVolume(this.wallTime()),
          timestamp: this.wallTime(),
        },
      });
      this.notePrice(market, "rest_ticker");
    });
    app.get("/v2/ticker/:symbol", (req, res) => {
      const market = marketOf(req, res);
      if (!market) return;
      const hours = market.candles.series("1hr", this.wallTime(), 24);
      const price = decimal(market.quotedPrice);
      publicReply(req.path, res, 200, {
        symbol: market.upper,
        open: String(hours.at(-1)![1]),
        high: String(Math.max(...hours.map((h) => h[2]))),
        low: String(Math.min(...hours.map((h) => h[3]))),
        close: price,
        changes: hours.map((h) => String(h[4])),
        bid: price,
        ask: price,
      });
      this.notePrice(market, "rest_ticker");
    });
    app.get("/v1/pricefeed", (req, res) => {
      publicReply(
        req.path,
        res,
        200,
        this.markets.map((m) => ({
          pair: m.upper,
          price: decimal(m.quotedPrice),
          percentChange24h: "0.0000",
        })),
      );
      for (const market of this.markets)
        this.notePrice(market, "rest_pricefeed");
    });
    app.get("/v1/book/:symbol", (req, res) => {
      const market = marketOf(req, res);
      if (!market) return;
      const price = decimal(market.quotedPrice);
      const timestamp = String(Math.floor(this.wallTime() / 1000));
      const depth = market.depth();
      publicReply(req.path, res, 200, {
        bids: [{ price, amount: decimal(depth.bid), timestamp }],
        asks: [{ price, amount: decimal(depth.ask), timestamp }],
      });
      this.notePrice(market, "rest_book");
    });
    app.get("/v1/trades/:symbol", (req, res) => {
      const market = marketOf(req, res);
      if (!market) return;
      const limit = Math.min(
        Math.max(Number(req.query.limit_trades ?? 50) || 50, 1),
        MAX_PRINTS,
      );
      let since = Number(req.query.timestamp ?? 0) || 0;
      if (since && since < 1e12) since *= 1000;
      const trades = market.prints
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
      const market = marketOf(req, res);
      if (!market) return;
      const timeframe = String(req.params.timeframe);
      if (!isTimeframe(timeframe)) {
        publicReply(req.path, res, 400, {
          result: "error",
          reason: "InvalidTimeframe",
          message: "Unsupported time frame",
        });
        return;
      }
      const rows = market.candles.series(timeframe, this.wallTime(), 1000);
      publicReply(req.path, res, 200, rows, {
        candles: rows.length,
        latest: rows[0],
      });
      this.notePrice(market, "rest_candles");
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
  /** The market with this symbol (any case), if the scenario simulates it. */
  market(symbol: string): Market | undefined {
    const lower = symbol.toLowerCase();
    return this.markets.find((m) => m.symbol === lower);
  }
  /** The primary market's book; order lookups through it span all markets. */
  get book(): Book {
    return this.markets[0]!.book;
  }
  /** The primary market's candles. */
  get candles(): CandleStore {
    return this.markets[0]!.candles;
  }
  /** The primary market's quoted price. */
  get quotedPrice(): bigint {
    return this.markets[0]!.quotedPrice;
  }
  /** Each quote group may run an independent REST client against the same account. */
  private restKeys(): string[] {
    return [
      credentials.apiKey,
      ...new Set(
        this.markets.map((m) => `${credentials.apiKey}-${m.spec.quote}`),
      ),
    ];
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
      !this.restKeys().includes(header(req, "X-GEMINI-APIKEY") ?? "") ||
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
    const key = header(req, "X-GEMINI-APIKEY")!;
    if (nonce <= (this.nonces.get(key) ?? 0n)) throw new Error("InvalidNonce");
    this.nonces.set(key, nonce);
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
  get streamsDisconnected(): boolean {
    return this.disconnected;
  }
  /** Places an order in its market's book. */
  placeOrder(payload: Record<string, unknown>): ExchangeOrder {
    const market = this.market(String(payload.symbol ?? ""));
    if (!market) throw new Error("InvalidSymbol");
    return market.book.create(payload, this.currentIntent);
  }
  private route(path: string, p: Record<string, unknown>): unknown {
    switch (path) {
      case "/v1/order/new":
        return this.placeOrder(p);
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
      case "/v1/mytrades": {
        const market = this.market(String(p.symbol ?? ""));
        if (!market) throw new Error("InvalidSymbol");
        return this.store.trades
          .filter((trade) => trade.symbol === market.symbol)
          .map((trade) => {
            const { intent_id: internal, ...t } = trade;
            void internal;
            const time = this.tradeTimes.get(String(t.tid)) ?? this.epoch;
            return {
              ...t,
              timestamp: Math.floor(time / 1000),
              timestampms: time,
            };
          });
      }
      case "/v1/balances":
        return this.ledger.assets.map((asset) => ({
          currency: asset.toUpperCase(),
          type: "exchange",
          amount: decimal(this.ledger.balances[asset]!),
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
    const v1 = /^\/v1\/marketdata\/([a-z]+)$/.exec(path);
    if (v1) {
      if (this.market(v1[1]!)) accept(this.streams);
      else refuse("404 Not Found");
    } else if (path === "/v2/marketdata") accept(this.marketStreams);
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
    const live = this.book
      .active()
      .filter((o) => !symbols.length || symbols.includes(o.symbol));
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
    const subscriber: MarketSubscriber = {
      l2: new Set(),
      candles: new Set(),
      levels: new Map(),
    };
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
        const markets = symbols.map((s) => this.market(s));
        if (!supported || !symbols.length || markets.some((m) => !m)) {
          this.sendJson(socket, {
            result: "error",
            reason: supported ? "InvalidSymbol" : "InvalidSubscription",
            message: `Unsupported subscription ${name}`,
          });
          continue;
        }
        this.history.add("market_subscribed", { name, symbols });
        for (const market of markets as Market[]) {
          if (name === "l2") {
            subscriber.l2.add(market.symbol);
            if (market.frozen) continue;
            const depth = market.depth();
            const price = market.quotedPrice;
            subscriber.levels.set(market.symbol, price);
            this.sendJson(socket, {
              type: "l2_updates",
              symbol: market.upper,
              changes: [
                ["buy", decimal(price), decimal(depth.bid)],
                ["sell", decimal(price), decimal(depth.ask)],
              ],
              trades: market.prints
                .slice(-50)
                .map((p) => this.tradeMessage(market, p)),
              auction_events: [],
            });
            this.notePrice(market, "v2_l2");
          } else if (timeframe && isTimeframe(timeframe)) {
            subscriber.candles.add(`${market.symbol}:${timeframe}`);
            if (market.frozen) continue;
            this.sendJson(socket, {
              type: `candles_${timeframe}_updates`,
              symbol: market.upper,
              changes: market.candles.series(timeframe, this.wallTime(), 500),
            });
            this.notePrice(market, "v2_candles");
          }
        }
      }
    });
    this.startHeartbeat();
  }
  private tradeMessage(market: Market, print: Print): Record<string, unknown> {
    return {
      type: "trade",
      symbol: market.upper,
      event_id: print.tid,
      timestamp: print.wall,
      price: decimal(print.price),
      quantity: decimal(PRINT_AMOUNT),
      side: "buy",
    };
  }
  private publishMarket(market: Market, print: Print): void {
    for (const [socket, subscriber] of this.marketSubscribers) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      let sent = false;
      if (subscriber.l2.has(market.symbol)) {
        const depth = market.depth();
        const level = subscriber.levels.get(market.symbol);
        const changes: [string, string, string][] = [];
        if (level !== undefined && level !== print.price)
          changes.push(
            ["buy", decimal(level), "0"],
            ["sell", decimal(level), "0"],
          );
        changes.push(
          ["buy", decimal(print.price), decimal(depth.bid)],
          ["sell", decimal(print.price), decimal(depth.ask)],
        );
        subscriber.levels.set(market.symbol, print.price);
        this.sendJson(socket, {
          type: "l2_updates",
          symbol: market.upper,
          changes,
        });
        this.sendJson(socket, this.tradeMessage(market, print));
        sent = true;
      }
      for (const key of subscriber.candles) {
        const [symbol, timeframe] = key.split(":") as [string, string];
        if (symbol !== market.symbol || !isTimeframe(timeframe)) continue;
        this.sendJson(socket, {
          type: `candles_${timeframe}_updates`,
          symbol: market.upper,
          changes: market.candles.series(timeframe, this.wallTime(), 1),
        });
        sent = true;
      }
      if (sent)
        this.history.add(
          "price",
          {
            symbol: market.symbol,
            price: decimal(print.price),
            tick: this.tickNumber,
            channel: "v2",
          },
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
  notePrice(market: Market, channel: string): void {
    if (market.frozen) return;
    this.history.add(
      "price",
      {
        symbol: market.symbol,
        price: decimal(market.book.price),
        tick: this.tickNumber,
        channel,
      },
      "out",
    );
  }
  async start(port = 0, host = "127.0.0.1"): Promise<ExchangeEnvironment> {
    this.server.listen(port, host);
    await once(this.server, "listening");
    const address = this.server.address();
    if (!address || typeof address === "string")
      throw new Error("No listening address");
    const hostname = host.includes(":") ? `[${host}]` : host;
    return {
      restUrl: `http://${hostname}:${address.port}`,
      wsUrl: `ws://${hostname}:${address.port}/v1/marketdata/${this.markets[0]!.symbol}`,
      ...credentials,
      symbols: this.markets.map((m) => m.symbol),
      sessions: Object.fromEntries(
        this.markets.map((m) => [
          m.spec.quote,
          {
            apiKey: `${credentials.apiKey}-${m.spec.quote}`,
            apiSecret: credentials.apiSecret,
          },
        ]),
      ),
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
        ...("symbol" in fired.fault && fired.fault.symbol
          ? { symbol: fired.fault.symbol }
          : {}),
      });
      if (fired.fault.type === "frozen_prices" && "for_ticks" in fired.fault) {
        const until = this.tickNumber + fired.fault.for_ticks;
        const only = fired.fault.symbol;
        for (const market of this.markets)
          if (!only || market.symbol === only) market.freeze(until);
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
    for (const market of this.markets) {
      market.move(this.random());
      if (market.frozen) continue;
      const print: Print = {
        tid: ++this.printId,
        wall: this.wallTime(),
        price: market.book.price,
      };
      market.record(print);
      if (this.disconnected) continue;
      for (const [socket, symbol] of this.streamSymbols)
        if (symbol === market.symbol) this.sendPrice(socket, market);
      this.publishMarket(market, print);
      this.fast.tick(market, {
        tid: print.tid,
        price: print.price,
        amount: PRINT_AMOUNT,
      });
    }
  }
  private sendPrice(socket: WebSocket, market: Market): void {
    if (socket.readyState !== WebSocket.OPEN || market.frozen) return;
    const message = {
      type: "update",
      eventId: this.tickNumber,
      socket_sequence: this.tickNumber,
      events: [
        {
          type: "trade",
          tid: this.tickNumber,
          price: decimal(market.book.price),
          amount: decimal(PRINT_AMOUNT),
          makerSide: "ask",
        },
      ],
    };
    socket.send(JSON.stringify(message));
    this.history.add(
      "price",
      {
        symbol: market.symbol,
        price: decimal(market.book.price),
        tick: this.tickNumber,
      },
      "out",
    );
  }
  endFaults(): void {
    this.scheduler.enabled = false;
    for (const market of this.markets) market.unfreeze();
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
