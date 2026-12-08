import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadGitHubToken } from "./auth";
import { getLogFilePath, getProxyConfigDir } from "./config";

export const SERVICE_LABEL = "com.copilot-proxy.agent";

export interface LaunchAgentOptions {
  label?: string;
  programArguments: string[];
  workingDirectory: string;
  stdoutPath: string;
  stderrPath: string;
  environment?: Record<string, string>;
}

export interface ServiceInstallOptions {
  host: string;
  port: number;
  noStart?: boolean;
}

export interface LaunchctlStatus {
  loaded: boolean;
  running: boolean;
  pid?: number;
  lastExitCode?: number;
  state?: string;
}

export function getLaunchAgentsDir(): string {
  return join(homedir(), "Library", "LaunchAgents");
}

export function getPlistPath(label = SERVICE_LABEL): string {
  return join(getLaunchAgentsDir(), `${label}.plist`);
}

export function getLaunchdLogPath(): string {
  return join(getProxyConfigDir(), "launchd.log");
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildLaunchAgentPlist(options: LaunchAgentOptions): string {
  const label = options.label ?? SERVICE_LABEL;
  const envEntries = Object.entries(options.environment ?? {}).filter(([, v]) => v !== "");

  const argsXml = options.programArguments
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");

  const envXml =
    envEntries.length > 0
      ? `  <key>EnvironmentVariables</key>
  <dict>
${envEntries
  .map(
    ([k, v]) => `    <key>${escapeXml(k)}</key>
    <string>${escapeXml(v)}</string>`,
  )
  .join("\n")}
  </dict>\n`
      : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(options.workingDirectory)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(options.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(options.stderrPath)}</string>
${envXml}</dict>
</plist>
`;
}

export function parseLaunchctlPrint(output: string): LaunchctlStatus {
  const stateMatch = output.match(/^\s*state\s*=\s*(.+)$/m);
  const pidMatch = output.match(/^\s*pid\s*=\s*(\d+)$/m);
  const exitMatch = output.match(/^\s*last exit code\s*=\s*(-?\d+)$/m);

  const state = stateMatch?.[1]?.trim();
  const pid = pidMatch ? Number(pidMatch[1]) : undefined;
  const lastExitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  const running = state === "running" || (pid !== undefined && pid > 0);

  return {
    loaded: true,
    running,
    pid,
    lastExitCode,
    state,
  };
}

export function parsePlistEndpoint(plistContent: string): { host: string; port: number } {
  let host = "127.0.0.1";
  let port = 4141;

  const argsBlock = plistContent.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!argsBlock?.[1]) return { host, port };

  const strings = [...argsBlock[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1] ?? "");
  for (let i = 0; i < strings.length; i++) {
    if (strings[i] === "--host" && strings[i + 1]) {
      host = strings[++i]!;
    } else if ((strings[i] === "--port" || strings[i] === "-p") && strings[i + 1]) {
      const parsed = Number(strings[++i]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        port = parsed;
      }
    }
  }
  return { host, port };
}

function assertMacOS(): void {
  if (process.platform !== "darwin") {
    throw new Error("Built-in daemon management currently supports macOS (launchd) only.");
  }
}

function getGuiDomain(): string {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("Unable to determine current user UID for launchctl.");
  }
  return `gui/${uid}`;
}

function getServiceTarget(): string {
  return `${getGuiDomain()}/${SERVICE_LABEL}`;
}

function runLaunchctl(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["launchctl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

function resolveProgramAndWorkdir(host: string, port: number): {
  programArguments: string[];
  workingDirectory: string;
} {
  const entry = process.argv[1];
  const isBundledBinary = !entry || entry.startsWith("/$bunfs/") || entry === process.execPath;

  if (isBundledBinary) {
    return {
      programArguments: [
        process.execPath,
        "serve",
        "--quiet",
        "--host",
        host,
        "--port",
        String(port),
      ],
      workingDirectory: homedir(),
    };
  }

  const resolvedEntry = resolve(entry);
  const projectDir = resolve(dirname(resolvedEntry), "..");
  return {
    programArguments: [
      process.execPath,
      resolvedEntry,
      "serve",
      "--quiet",
      "--host",
      host,
      "--port",
      String(port),
    ],
    workingDirectory: existsSync(join(projectDir, "package.json")) ? projectDir : process.cwd(),
  };
}

function collectServiceEnvironment(): Record<string, string> {
  const env: Record<string, string> = {
    HOME: homedir(),
    PATH: process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  };

  const passthroughKeys = [
    "XDG_CONFIG_HOME",
    "COPILOT_PROXY_DIR",
    "COPILOT_PROXY_LOG",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ];
  for (const key of passthroughKeys) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  return env;
}

export async function isPortAvailable(host: string, port: number): Promise<boolean> {
  return await new Promise<boolean>((resolvePromise) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolvePromise(false));
    srv.once("listening", () => {
      srv.close(() => resolvePromise(true));
    });
    srv.listen(port, host);
  });
}

async function checkHealth(host: string, port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForHealth(host: string, port: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkHealth(host, port)) return true;
    await Bun.sleep(200);
  }
  return false;
}

function getLaunchctlStatus(): LaunchctlStatus {
  const res = runLaunchctl(["print", getServiceTarget()]);
  if (res.exitCode !== 0) {
    return { loaded: false, running: false };
  }
  return parseLaunchctlPrint(res.stdout);
}

function getConfiguredEndpoint(): { host: string; port: number } {
  const plistPath = getPlistPath();
  if (!existsSync(plistPath)) {
    return {
      host: process.env.HOST || "127.0.0.1",
      port: Number(process.env.PORT || 4141),
    };
  }
  return parsePlistEndpoint(readFileSync(plistPath, "utf8"));
}

export async function installService(options: ServiceInstallOptions): Promise<void> {
  assertMacOS();

  const token = loadGitHubToken();
  if (!token) {
    throw new Error("No GitHub Copilot token found. Run `bun run login` first.");
  }

  const plistPath = getPlistPath();
  const launchdLogPath = getLaunchdLogPath();
  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(dirname(launchdLogPath), { recursive: true, mode: 0o700 });

  const { programArguments, workingDirectory } = resolveProgramAndWorkdir(
    options.host,
    options.port,
  );
  const plistXml = buildLaunchAgentPlist({
    label: SERVICE_LABEL,
    programArguments,
    workingDirectory,
    stdoutPath: launchdLogPath,
    stderrPath: launchdLogPath,
    environment: collectServiceEnvironment(),
  });

  // Unload existing LaunchAgent first if loaded
  const existing = getLaunchctlStatus();
  if (existing.loaded) {
    runLaunchctl(["bootout", getServiceTarget()]);
    await Bun.sleep(300);
  }

  writeFileSync(plistPath, plistXml, { mode: 0o644 });
  console.log(`Installed LaunchAgent plist: ${plistPath}`);
  console.log(`  Endpoint:  http://${options.host}:${options.port}/v1`);
  console.log(`  Proxy log: ${getLogFilePath()}`);
  console.log(`  Daemon log:${launchdLogPath}`);

  if (options.noStart) {
    console.log("Skipped starting service (--no-start). Run `bun run service:start` when ready.");
    return;
  }

  const portFree = await isPortAvailable(options.host, options.port);
  if (!portFree) {
    console.log("");
    console.log(
      `Port ${options.host}:${options.port} is currently in use (probably by a foreground \`bun run serve\`).`,
    );
    console.log(
      "Stop the existing process first, then run `bun run service:start` to start the background daemon.",
    );
    return;
  }

  await startService();
}

export async function startService(): Promise<void> {
  assertMacOS();

  const plistPath = getPlistPath();
  if (!existsSync(plistPath)) {
    throw new Error(`Service is not installed (${plistPath} not found). Run \`bun run service:install\` first.`);
  }

  const { host, port } = getConfiguredEndpoint();
  const status = getLaunchctlStatus();
  if (status.loaded && status.running) {
    console.log(`Service is already running (PID ${status.pid ?? "unknown"}) on http://${host}:${port}`);
    return;
  }

  const portFree = await isPortAvailable(host, port);
  if (!portFree) {
    throw new Error(
      `Port ${host}:${port} is already in use by another process. Stop it first before starting the daemon.`,
    );
  }

  if (status.loaded) {
    const kick = runLaunchctl(["kickstart", "-k", getServiceTarget()]);
    if (kick.exitCode !== 0) {
      throw new Error(`launchctl kickstart failed: ${kick.stderr.trim() || kick.stdout.trim()}`);
    }
  } else {
    const boot = runLaunchctl(["bootstrap", getGuiDomain(), plistPath]);
    if (boot.exitCode !== 0) {
      throw new Error(`launchctl bootstrap failed: ${boot.stderr.trim() || boot.stdout.trim()}`);
    }
  }

  const healthy = await waitForHealth(host, port);
  const after = getLaunchctlStatus();
  if (healthy) {
    console.log(
      `Service started (PID ${after.pid ?? "unknown"}) and healthy at http://${host}:${port}/v1`,
    );
  } else {
    console.warn(
      `Service loaded (PID ${after.pid ?? "unknown"}), but http://${host}:${port}/health did not respond yet. Check logs with \`bun run logs\` or ${getLaunchdLogPath()}.`,
    );
  }
}

export async function stopService(): Promise<void> {
  assertMacOS();

  const status = getLaunchctlStatus();
  if (!status.loaded) {
    console.log("Service is not currently running.");
    return;
  }

  const res = runLaunchctl(["bootout", getServiceTarget()]);
  if (res.exitCode !== 0) {
    throw new Error(`launchctl bootout failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  console.log("Service stopped.");
}

export async function restartService(): Promise<void> {
  assertMacOS();

  const plistPath = getPlistPath();
  if (!existsSync(plistPath)) {
    throw new Error(`Service is not installed (${plistPath} not found). Run \`bun run service:install\` first.`);
  }

  const { host, port } = getConfiguredEndpoint();
  const status = getLaunchctlStatus();
  if (status.loaded) {
    const kick = runLaunchctl(["kickstart", "-k", getServiceTarget()]);
    if (kick.exitCode !== 0) {
      throw new Error(`launchctl kickstart failed: ${kick.stderr.trim() || kick.stdout.trim()}`);
    }
    const healthy = await waitForHealth(host, port);
    const after = getLaunchctlStatus();
    if (healthy) {
      console.log(
        `Service restarted (PID ${after.pid ?? "unknown"}) and healthy at http://${host}:${port}/v1`,
      );
    } else {
      console.warn(
        `Service restarted (PID ${after.pid ?? "unknown"}), but http://${host}:${port}/health did not respond yet. Check logs with \`bun run logs\`.`,
      );
    }
    return;
  }

  await startService();
}

export async function uninstallService(): Promise<void> {
  assertMacOS();

  const status = getLaunchctlStatus();
  if (status.loaded) {
    runLaunchctl(["bootout", getServiceTarget()]);
  }

  const plistPath = getPlistPath();
  if (existsSync(plistPath)) {
    unlinkSync(plistPath);
    console.log(`Uninstalled LaunchAgent and removed ${plistPath}`);
  } else {
    console.log("Service is not installed.");
  }
}

export async function printServiceStatus(): Promise<void> {
  assertMacOS();

  const plistPath = getPlistPath();
  const installed = existsSync(plistPath);
  const { host, port } = getConfiguredEndpoint();
  const status = getLaunchctlStatus();
  const healthy = await checkHealth(host, port);

  console.log(`Label:      ${SERVICE_LABEL}`);
  console.log(`Installed:  ${installed ? `yes (${plistPath})` : "no"}`);
  console.log(
    `Launchd:    ${status.loaded ? `${status.state ?? (status.running ? "running" : "loaded")}${status.pid ? ` (PID ${status.pid})` : ""}` : "not loaded"}`,
  );
  console.log(`Endpoint:   http://${host}:${port}/v1`);
  console.log(`Health:     ${healthy ? "ok" : "unreachable"}`);
  console.log(`Proxy log:  ${getLogFilePath()}`);
  console.log(`Daemon log: ${getLaunchdLogPath()}`);
}
