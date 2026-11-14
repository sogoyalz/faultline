export interface BotEnvironment {
  restUrl: string;
  wsUrl: string;
  apiKey: string;
  apiSecret: string;
}
export interface Intent {
  id: string;
  side: "buy" | "sell";
  amount: string;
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
  staleMs?: number;
  attempts?: number;
  retryMs?: number;
  now?: () => number;
}
