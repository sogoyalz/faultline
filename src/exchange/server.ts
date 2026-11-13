import { createServer, type Server } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import express, { type Response } from "express";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { units, decimal } from "../../bots/shared/money.js";
import { History } from "../history/index.js";
import { rng, Scheduler } from "../faults/index.js";
import { type Scenario } from "../scenario.js";
import { Ledger } from "./ledger.js";
import { Book } from "./book.js";

export const credentials = {
  apiKey: "account-faultline-test-key",
  apiSecret: "faultline-test-secret",
};
export class Exchange {
  time = 0;
  tickNumber = 0;
  currentIntent?: string;
  readonly history = new History(() => this.time);
  readonly ledger = new Ledger();
  readonly book: Book;
  readonly scheduler: Scheduler;
  readonly server: Server;
  readonly streams: WebSocketServer;
  private nonce = 0n;
  private requestNumber = 0;
  private freezeUntil = 0;
  private disconnected = false;
  private random: () => number;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  constructor(readonly scenario: Scenario) {
    this.book = new Book(
      this.ledger,
      this.history,
      units(scenario.market.start_price),
      units(scenario.market.liquidity),
    );
    this.scheduler = new Scheduler(scenario.seed, scenario.faults);
    this.random = rng(scenario.seed);
    const app = express();
    this.server = createServer(app);
    this.streams = new WebSocketServer({
      server: this.server,
      path: "/v1/marketdata/btcusd",
      maxPayload: 65536,
    });
    this.streams.on("connection", (socket) => {
      socket.on("error", () => {});
      if (this.disconnected) socket.terminate();
      else this.sendPrice(socket);
    });
    const publicReply = (
      endpoint: string,
      res: Response,
      status: number,
      reply: unknown,
    ) => {
      const request = this.history.add("request", { endpoint }, "in");
      this.history.add(
        "reply",
        { endpoint, request_seq: request.seq, status, reply },
        "out",
      );
      res.status(status).json(reply);
    };
    app.get("/v1/symbols", (req, res) =>
      publicReply(req.path, res, 200, ["btcusd"]),
    );
    app.get("/v1/symbols/details/:symbol", (req, res) => {
      if (req.params.symbol !== "btcusd") {
        publicReply(req.path, res, 404, {
          result: "error",
          reason: "InvalidSymbol",
          message: "Unknown symbol",
        });
        return;
      }
      publicReply(req.path, res, 200, {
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
      });
    });
    app.post(/.*/, (req, res) => {
      const endpoint = req.path;
      let payload: Record<string, unknown>;
      try {
        const encoded = req.header("X-GEMINI-PAYLOAD") ?? "";
        const signature = req.header("X-GEMINI-SIGNATURE") ?? "";
        const expected = createHmac("sha384", credentials.apiSecret)
          .update(encoded)
          .digest();
        const supplied = Buffer.from(signature, "hex");
        if (
          !/^[a-fA-F0-9]{96}$/.test(signature) ||
          req.header("X-GEMINI-APIKEY") !== credentials.apiKey ||
          supplied.length !== expected.length ||
          !timingSafeEqual(supplied, expected)
        )
          throw new Error("InvalidSignature");
        payload = z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(Buffer.from(encoded, "base64").toString()));
        if (payload.request !== endpoint) throw new Error("EndpointMismatch");
        if (!/^\d+$/.test(String(payload.nonce)))
          throw new Error("InvalidNonce");
        const nonce = BigInt(String(payload.nonce));
        if (nonce <= this.nonce) throw new Error("InvalidNonce");
        this.nonce = nonce;
        if (
          Number(req.header("content-length") ?? 0) > 0 ||
          req.header("transfer-encoding")
        )
          throw new Error("InvalidBody");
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
      const incoming = this.history.add(
        "request",
        { endpoint, payload, intent_id: this.currentIntent },
        "in",
      );
      const fired =
        endpoint === "/v1/order/new"
          ? this.scheduler.request(++this.requestNumber)
          : undefined;
      if (fired)
        this.history.add("fault", {
          type: fired.fault.type,
          index: fired.index,
          request: this.requestNumber,
          tick: this.tickNumber,
          request_seq: incoming.seq,
        });
      let status = 200;
      let reply: unknown;
      if (fired?.fault.type === "rate_limit") {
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
          status = 400;
          const reason =
            error instanceof Error ? error.message : "InvalidRequest";
          reply = { result: "error", reason, message: reason };
        }
      }
      // A fault never turns a rejected order into an accepted one.
      if (status === 200 && fired?.fault.type === "lost_ack") {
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
      if (status === 200 && fired?.fault.type === "error_after_accept") {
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
      if (
        status === 200 &&
        fired?.fault.type === "late_ack" &&
        "delay_ms" in fired.fault
      ) {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          send();
        }, fired.fault.delay_ms);
        this.timers.add(timer);
      } else send();
    });
    app.use((req, res) => {
      publicReply(req.path, res, 404, {
        result: "error",
        reason: "EndpointNotFound",
        message: "Unsupported endpoint",
      });
    });
  }
  private route(path: string, p: Record<string, unknown>): unknown {
    switch (path) {
      case "/v1/order/new":
        return this.book.create(p, this.currentIntent);
      case "/v1/order/status":
        return this.book.status(p);
      case "/v1/order/cancel":
        return this.book.cancel(String(p.order_id));
      case "/v1/orders":
        return this.book.active();
      case "/v1/mytrades":
        if (p.symbol !== "btcusd") throw new Error("InvalidSymbol");
        return this.book.trades;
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
      wsUrl: `ws://${hostname}:${address.port}/v1/marketdata/btcusd`,
      ...credentials,
    };
  }
  beginIntent(number: number, id: string): void {
    this.currentIntent = id;
    this.history.add("intent", { id });
    for (const fired of this.scheduler.streams(number)) {
      this.history.add("fault", {
        type: fired.fault.type,
        index: fired.index,
        tick: this.tickNumber,
        intent: number,
      });
      if (fired.fault.type === "frozen_prices" && "for_ticks" in fired.fault)
        this.freezeUntil = this.tickNumber + fired.fault.for_ticks;
      if (fired.fault.type === "silent_disconnect") {
        this.disconnected = true;
        for (const socket of this.streams.clients) socket.terminate();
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
    if (this.tickNumber > this.freezeUntil && !this.disconnected)
      for (const socket of this.streams.clients) this.sendPrice(socket);
  }
  private sendPrice(socket: WebSocket): void {
    if (
      socket.readyState !== WebSocket.OPEN ||
      this.tickNumber < this.freezeUntil
    )
      return;
    const message = {
      type: "update",
      eventId: this.tickNumber,
      socket_sequence: this.tickNumber,
      events: [
        {
          type: "trade",
          tid: this.tickNumber,
          price: decimal(this.book.price),
          amount: "0.001",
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
    this.disconnected = false;
    this.currentIntent = undefined;
    this.history.add("faults_stopped");
  }
  async stop(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const socket of this.streams.clients) socket.terminate();
    this.streams.close();
    this.server.closeAllConnections();
    if (this.server.listening)
      await new Promise<void>((resolve, reject) =>
        this.server.close((error) => (error ? reject(error) : resolve())),
      );
  }
}
