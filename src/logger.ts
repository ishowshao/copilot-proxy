import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { getLogFilePath } from "./config";

const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB

export interface LoggerOptions {
  stdout?: boolean;
  filePath?: string | null;
}

function formatTimestamp(d = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

export class ProxyLogger {
  private readonly stdout: boolean;
  readonly filePath: string | null;

  constructor(options: LoggerOptions = {}) {
    this.stdout = options.stdout ?? true;
    this.filePath = options.filePath === undefined ? getLogFilePath() : options.filePath;
  }

  info(message: string): void {
    this.write("INFO", message);
  }

  warn(message: string): void {
    this.write("WARN", message);
  }

  error(message: string): void {
    this.write("ERR ", message);
  }

  private write(level: string, message: string): void {
    const line = `${formatTimestamp()} [${level}] ${message}`;
    if (this.stdout) {
      if (level === "ERR ") {
        console.error(line);
      } else {
        console.log(line);
      }
    }
    if (!this.filePath) return;

    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      try {
        const st = statSync(this.filePath);
        if (st.size >= MAX_LOG_BYTES) {
          renameSync(this.filePath, `${this.filePath}.1`);
        }
      } catch {
        // file does not exist yet
      }
      appendFileSync(this.filePath, line + "\n", { mode: 0o600 });
    } catch {
      // never fail a request due to log write error
    }
  }
}
