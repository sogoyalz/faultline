export interface BotEnvironment {
  restUrl: string;
  /** Version 1 market data URL of the first market. */
  wsUrl: string;
  apiKey: string;
  apiSecret: string;
  /** Lowercase symbols of every simulated market; absent means `btcusd`. */
  symbols?: string[];
  /** Separate REST nonce domains sharing the same simulated account, by quote asset. */
  sessions?: Record<string, { apiKey: string; apiSecret: string }>;
}
export interface Intent {
  id: string;
  side: "buy" | "sell";
  /** Base-asset amount, as a decimal string. */
  amount: string;
  /** Lowercase market symbol; absent means `btcusd`. */
  symbol?: string;
}
export interface BotAdapter {
  start(env: BotEnvironment): Promise<void>;
  placeIntent?(intent: Intent): Promise<void>;
  /** Autonomous adapters stop new submissions and drain outstanding work here. */
  quiesce?(): Promise<void>;
  position(): Promise<Record<string, string>>;
  stop(): Promise<void>;
}
export interface BotOptions {
  timeoutMs?: number;
  /** Startup deadline is independent of intentionally short order deadlines. */
  startupTimeoutMs?: number;
  staleMs?: number;
  attempts?: number;
  retryMs?: number;
  now?: () => number;
}
