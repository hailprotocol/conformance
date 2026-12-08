// The target under test: started from a command, or reached at given ports,
// and driven through the control API of the README.

import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** Error a control command reported. `code` is a Hail error code when the target knows one. */
export class ControlError extends Error {
  readonly code: string | undefined;
  constructor(code: string | undefined, message: string) {
    super(code ? `${code}: ${message}` : message);
    this.code = code;
  }
}

/** What `info` answers. */
export interface TargetInfo {
  serverName: string;
  apiHost: string;
  software?: { name: string; version: string };
  /** Levels the target claims: `core`, `group`, `bridge`. */
  levels: string[];
}

/** A test principal pair from `newPair`. */
export interface Pair {
  owner: string;
  agent: string;
  ownerHandle: string;
  agentHandle: string;
}

/** A running target. */
export class Target {
  readonly apiPort: number;
  readonly controlPort: number;
  readonly #child: ChildProcess | undefined;
  info!: TargetInfo;

  private constructor(api: number, control: number, child?: ChildProcess) {
    this.apiPort = api;
    this.controlPort = control;
    this.#child = child;
  }

  /** Starts `command` with a shell and reads the port line from its stdout. */
  static async start(command: string, env: Record<string, string> = {}): Promise<Target> {
    const child = spawn(command, {
      shell: true,
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, ...env },
    });
    if (!child.stdout) throw new Error("no stdout");
    const lines = createInterface({ input: child.stdout });
    const first = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(
        () => fail(new Error("target did not print its ports in 600 s")),
        600_000,
      );
      lines.once("line", (l) => {
        clearTimeout(timer);
        ok(l);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        fail(new Error(`target exited with ${code} before printing its ports`));
      });
    });
    lines.on("line", (l) => process.stderr.write(`[target] ${l}\n`));
    const ports = JSON.parse(first) as { api: number; control: number };
    const t = new Target(ports.api, ports.control, child);
    t.info = (await t.call("info")) as TargetInfo;
    return t;
  }

  /** A target that is already running. */
  static async attach(api: number, control: number): Promise<Target> {
    const t = new Target(api, control);
    t.info = (await t.call("info")) as TargetInfo;
    return t;
  }

  /** Sends one control command. */
  async call(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const answer = await fetch(`http://127.0.0.1:${this.controlPort}/control`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(process.env.HAIL_CONTROL_TOKEN
          ? { authorization: `Bearer ${process.env.HAIL_CONTROL_TOKEN}` }
          : {}),
      },
      body: JSON.stringify({ cmd, ...args }),
    });
    const body = (await answer.json()) as {
      ok?: unknown;
      error?: { code?: string; message?: string } | string;
    };
    if (body.error !== undefined) {
      if (typeof body.error === "string") {
        const m = /^(HAIL_[A-Z_0-9]+)\b/.exec(body.error);
        throw new ControlError(m?.[1], body.error);
      }
      throw new ControlError(body.error.code, body.error.message ?? "");
    }
    return body.ok;
  }

  /** Like `call`, but returns the error instead of throwing. */
  async attempt(cmd: string, args: Record<string, unknown> = {}): Promise<unknown | ControlError> {
    try {
      return await this.call(cmd, args);
    } catch (e) {
      if (e instanceof ControlError) return e;
      throw e;
    }
  }

  async stop(): Promise<void> {
    if (!this.#child) return;
    const child = this.#child;
    await new Promise<void>((ok) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        ok();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        ok();
      });
      child.stdin?.end();
    });
  }
}
