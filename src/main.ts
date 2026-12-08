#!/usr/bin/env bun
import { existsSync, readFileSync, statSync, watch } from "node:fs";
import { CopilotAuthManager, loadGitHubToken, runDeviceFlowLogin } from "./auth";
import { getLogFilePath } from "./config";
import { CopilotClient } from "./copilot";
import { ProxyLogger } from "./logger";
import { startProxyServer } from "./server";
import {
  installService,
  printServiceStatus,
  restartService,
  startService,
  stopService,
  uninstallService,
} from "./service";

function printHelp(): void {
  console.log(`copilot-proxy - Lightweight local OpenAI-compatible proxy for GitHub Copilot

Usage:
  copilot-proxy login                         Sign in to GitHub Copilot via Device Flow
  copilot-proxy serve [options]               Start local OpenAI-compatible proxy server
  copilot-proxy service <action> [options]    Manage macOS background daemon (LaunchAgent)
  copilot-proxy models                        List available Copilot chat models
  copilot-proxy quota                         Show Copilot subscription plan & quota
  copilot-proxy logs [-n 50] [-f]             View persistent proxy logs

Serve options:
  --port, -p <number>   Port to listen on (default: 4141, or PORT env)
  --host <address>      Host to bind (default: 127.0.0.1)
  --quiet, -q           Disable stdout logs (still writes to proxy.log)

Service actions:
  install [--port 4141] [--host 127.0.0.1] [--no-start]
  start | stop | restart | status | uninstall
`);
}

function parseServeArgs(args: string[]): { host: string; port: number; verbose: boolean } {
  let host = process.env.HOST || "127.0.0.1";
  let port = Number(process.env.PORT || 4141);
  let verbose = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "--port" || arg === "-p") && args[i + 1]) {
      port = Number(args[++i]);
    } else if (arg === "--host" && args[i + 1]) {
      host = args[++i]!;
    } else if (arg === "--quiet" || arg === "-q") {
      verbose = false;
    }
  }

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  return { host, port, verbose };
}

async function cmdLogin(): Promise<void> {
  const result = await runDeviceFlowLogin();
  console.log("");
  console.log("Login succeeded!");
  if (result.user) console.log(`  User:  ${result.user}`);
  if (result.plan) console.log(`  Plan:  ${result.plan}`);
  console.log(`  Saved: ${result.savedPath}`);
}

async function cmdModels(): Promise<void> {
  const auth = new CopilotAuthManager();
  const client = new CopilotClient(auth);
  const models = await client.listModels();
  const chatModels = models.filter((m) => !m.capabilities?.type || m.capabilities.type === "chat");

  for (const m of chatModels) {
    const endpoints = m.supported_endpoints?.join(", ") || "/chat/completions";
    const ctx = m.capabilities?.limits?.max_context_window_tokens;
    const ctxStr = ctx ? `  ctx=${ctx}` : "";
    console.log(`${m.id.padEnd(28)} ${endpoints}${ctxStr}`);
  }
}

async function cmdQuota(): Promise<void> {
  const auth = new CopilotAuthManager();
  const client = new CopilotClient(auth);
  const raw = await client.getQuota();
  const login = typeof raw.login === "string" ? raw.login : "unknown";
  const plan =
    typeof raw.copilot_plan === "string"
      ? raw.copilot_plan
      : typeof raw.access_type_sku === "string"
        ? raw.access_type_sku
        : "unknown";
  const reset = typeof raw.quota_reset_date === "string" ? raw.quota_reset_date : undefined;

  console.log(`User:  ${login}`);
  console.log(`Plan:  ${plan}`);
  if (reset) console.log(`Reset: ${reset}`);

  const snapshots = raw.quota_snapshots as Record<string, Record<string, unknown>> | undefined;
  if (snapshots && typeof snapshots === "object") {
    for (const [name, snap] of Object.entries(snapshots)) {
      if (!snap || typeof snap !== "object") continue;
      if (snap.unlimited === true) {
        console.log(`  ${name}: unlimited`);
      } else {
        const rem = snap.remaining ?? "?";
        const ent = snap.entitlement ?? "?";
        const pct = typeof snap.percent_remaining === "number" ? ` (${snap.percent_remaining.toFixed(1)}% left)` : "";
        console.log(`  ${name}: ${rem}/${ent}${pct}`);
      }
    }
  }
}

async function cmdLogs(args: string[]): Promise<void> {
  let lines = 50;
  let follow = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "-n" || arg === "--lines") && args[i + 1]) {
      lines = Math.max(1, Number(args[++i]) || 50);
    } else if (arg === "-f" || arg === "--follow") {
      follow = true;
    }
  }

  const logPath = getLogFilePath();
  if (!existsSync(logPath)) {
    console.log(`No log file yet at ${logPath}`);
    return;
  }

  const content = readFileSync(logPath, "utf8");
  const allLines = content.split("\n");
  if (allLines[allLines.length - 1] === "") allLines.pop();
  const tail = allLines.slice(-lines);
  if (tail.length > 0) {
    console.log(tail.join("\n"));
  }

  if (!follow) return;

  let offset = statSync(logPath).size;
  console.log(`--- watching ${logPath} (Ctrl+C to stop) ---`);
  await new Promise<void>(() => {
    watch(logPath, () => {
      try {
        const size = statSync(logPath).size;
        if (size < offset) offset = 0; // rotated
        if (size === offset) return;
        const buf = readFileSync(logPath);
        const chunk = buf.subarray(offset, size).toString("utf8");
        offset = size;
        process.stdout.write(chunk);
      } catch {
        // ignore transient read errors
      }
    });
  });
}

async function cmdServe(args: string[]): Promise<void> {
  const { host, port, verbose } = parseServeArgs(args);
  const src = loadGitHubToken();
  if (!src) {
    console.error("No GitHub Copilot token found. Run `bun run login` first.");
    process.exit(1);
  }

  const logger = new ProxyLogger({ stdout: verbose });
  const server = startProxyServer({ host, port, verbose, logger });
  logger.info(
    `[server] listening on http://${server.hostname}:${server.port} (OpenAI base: http://${server.hostname}:${server.port}/v1)`,
  );
  logger.info(
    `[server] auth=${src.source}${src.user ? ` user=${src.user}` : ""}${src.path ? ` path=${src.path}` : ""} log=${logger.filePath ?? "disabled"}`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`[server] received ${signal}, shutting down`);
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

async function cmdService(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  switch (action) {
    case "install": {
      const { host, port } = parseServeArgs(rest);
      const noStart = rest.includes("--no-start");
      await installService({ host, port, noStart });
      break;
    }
    case "start":
      await startService();
      break;
    case "stop":
      await stopService();
      break;
    case "restart":
      await restartService();
      break;
    case "status":
      await printServiceStatus();
      break;
    case "uninstall":
      await uninstallService();
      break;
    default:
      console.error(
        "Usage: copilot-proxy service <install|start|stop|restart|status|uninstall> [options]",
      );
      process.exit(1);
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  switch (cmd) {
    case "login":
      await cmdLogin();
      break;
    case "serve":
      await cmdServe(rest);
      break;
    case "service":
      await cmdService(rest);
      break;
    case "models":
      await cmdModels();
      break;
    case "quota":
      await cmdQuota();
      break;
    case "logs":
      await cmdLogs(rest);
      break;
    default:
      console.error(`Unknown command: ${cmd}\n`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
