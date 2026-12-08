import { homedir } from "node:os";
import { join } from "node:path";

export const COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";
export const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
export const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
export const COPILOT_USER_URL = "https://api.github.com/copilot_internal/user";
export const DEFAULT_COPILOT_API_BASE = "https://api.githubcopilot.com";

export const COPILOT_BASE_HEADERS: Record<string, string> = {
  "Editor-Version": "vscode/1.140.0",
  "Editor-Plugin-Version": "copilot-chat/0.68.0",
  "Copilot-Integration-Id": "vscode-chat",
  "User-Agent": "GitHubCopilotChat/0.68.0",
};

export const COPILOT_API_VERSION = "2026-01-09";
export const COPILOT_MODELS_API_VERSION = "2026-08-01";

export function getConfigRoot(): string {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export function getProxyConfigDir(): string {
  return process.env.COPILOT_PROXY_DIR || join(getConfigRoot(), "copilot-proxy");
}

export function getAuthFilePath(): string {
  return join(getProxyConfigDir(), "auth.json");
}

export function getOpaqueDir(): string {
  return join(getProxyConfigDir(), "reasoning-opaque");
}

export function getLogFilePath(): string {
  return process.env.COPILOT_PROXY_LOG || join(getProxyConfigDir(), "proxy.log");
}
