import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A free local TCP port for a child process's control API. */
export async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  if (!address || typeof address === "string") throw new Error("No port");
  return address.port;
}

/** A child process whose recent output is kept for error messages. */
export class ManagedProcess {
  readonly child: ChildProcess;
  private exited: Promise<void>;
  private tail = "";
  private finished = false;
  constructor(command: string, args: string[], cwd: string) {
    this.child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (data: Buffer) => {
      this.tail = (this.tail + data.toString()).slice(-4000);
    };
    this.child.stdout?.on("data", collect);
    this.child.stderr?.on("data", collect);
    this.exited = new Promise<void>((resolve) => {
      this.child.once("exit", () => {
        this.finished = true;
        resolve();
      });
      this.child.once("error", (error) => {
        this.finished = true;
        this.tail += `\n${error.message}`;
        resolve();
      });
    });
  }
  get output(): string {
    return this.tail;
  }
  alive(): boolean {
    return (
      !this.finished &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }
  /** Sends SIGTERM, then SIGKILL if the process has not exited in time. */
  async stop(graceMs = 15_000): Promise<void> {
    if (!this.alive()) return;
    this.child.kill("SIGTERM");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), graceMs);
    await this.exited;
    clearTimeout(timer);
  }
}
