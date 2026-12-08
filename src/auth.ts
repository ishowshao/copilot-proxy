import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  COPILOT_BASE_HEADERS,
  COPILOT_CLIENT_ID,
  COPILOT_TOKEN_URL,
  COPILOT_USER_URL,
  DEFAULT_COPILOT_API_BASE,
  GITHUB_DEVICE_CODE_URL,
  GITHUB_OAUTH_TOKEN_URL,
  getAuthFilePath,
  getConfigRoot,
} from "./config";
import type { ProxyLogger } from "./logger";

export interface StoredAuth {
  github_token: string;
  user?: string;
  plan?: string;
  updated_at: string;
}

export interface TokenSource {
  token: string;
  user?: string;
  source: "env" | "saved" | "editor";
  path?: string;
}

export interface CopilotSession {
  token: string;
  expiresAt: number; // unix seconds
  apiBase: string;
}

interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

interface OAuthTokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

interface CopilotTokenApiResponse {
  token?: string;
  expires_at?: number;
  endpoints?: {
    api?: string;
  };
  message?: string;
}

export function saveGitHubToken(token: string, user?: string, plan?: string): string {
  const path = getAuthFilePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const payload: StoredAuth = {
    github_token: token,
    ...(user ? { user } : {}),
    ...(plan ? { plan } : {}),
    updated_at: new Date().toISOString(),
  };
  writeFileSync(path, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // ignore chmod error on non-posix fs
  }
  return path;
}

export function loadGitHubToken(): TokenSource | null {
  const envToken = process.env.GITHUB_COPILOT_TOKEN?.trim();
  if (envToken) {
    return { token: envToken, source: "env" };
  }

  const savedPath = getAuthFilePath();
  if (existsSync(savedPath)) {
    try {
      const parsed = JSON.parse(readFileSync(savedPath, "utf8")) as Partial<StoredAuth>;
      if (parsed.github_token?.trim()) {
        return {
          token: parsed.github_token.trim(),
          user: parsed.user,
          source: "saved",
          path: savedPath,
        };
      }
    } catch {
      // fall through
    }
  }

  // Fallback: read existing Copilot editor sign-in (~/.config/github-copilot/apps.json or hosts.json)
  const editorDir = join(getConfigRoot(), "github-copilot");
  for (const filename of ["apps.json", "hosts.json"]) {
    const filePath = join(editorDir, filename);
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<
        string,
        { oauth_token?: string; user?: string }
      >;
      const keys = Object.keys(parsed).sort();
      for (const key of keys) {
        if (!key.startsWith("github.com")) continue;
        const entry = parsed[key];
        if (entry?.oauth_token?.trim()) {
          return {
            token: entry.oauth_token.trim(),
            user: entry.user,
            source: "editor",
            path: filePath,
          };
        }
      }
    } catch {
      // ignore malformed file
    }
  }

  return null;
}

async function postGitHubForm<T>(url: string, params: Record<string, string>): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GitHub HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as T;
}

export async function fetchCopilotUserInfo(
  githubToken: string,
): Promise<{ login?: string; plan?: string; raw: Record<string, unknown> }> {
  const res = await fetch(COPILOT_USER_URL, {
    method: "GET",
    headers: {
      Authorization: `token ${githubToken}`,
      Accept: "application/json",
      ...COPILOT_BASE_HEADERS,
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Copilot user info failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const raw = JSON.parse(text) as Record<string, unknown>;
  const login = typeof raw.login === "string" ? raw.login : undefined;
  const plan =
    typeof raw.copilot_plan === "string"
      ? raw.copilot_plan
      : typeof raw.access_type_sku === "string"
        ? raw.access_type_sku
        : undefined;
  return { login, plan, raw };
}

export async function runDeviceFlowLogin(): Promise<{
  token: string;
  user?: string;
  plan?: string;
  savedPath: string;
}> {
  const dc = await postGitHubForm<DeviceCodeResponse>(GITHUB_DEVICE_CODE_URL, {
    client_id: COPILOT_CLIENT_ID,
    scope: "read:user",
  });

  if (!dc.device_code || !dc.user_code) {
    throw new Error("GitHub did not return a device_code / user_code");
  }

  const verifyUrl = dc.verification_uri || "https://github.com/login/device";
  console.log("");
  console.log("GitHub Copilot Device Login");
  console.log(`  1. Open:  ${verifyUrl}`);
  console.log(`  2. Enter: ${dc.user_code}`);
  console.log("");
  console.log("Waiting for authorization...");

  let intervalMs = Math.max(dc.interval || 5, 5) * 1000;
  const deadline = Date.now() + (dc.expires_in || 900) * 1000;

  while (Date.now() < deadline) {
    await Bun.sleep(intervalMs);
    const tok = await postGitHubForm<OAuthTokenResponse>(GITHUB_OAUTH_TOKEN_URL, {
      client_id: COPILOT_CLIENT_ID,
      device_code: dc.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });

    if (tok.access_token) {
      let user: string | undefined;
      let plan: string | undefined;
      try {
        const info = await fetchCopilotUserInfo(tok.access_token);
        user = info.login;
        plan = info.plan;
      } catch {
        // non-fatal, token can still be saved
      }
      const savedPath = saveGitHubToken(tok.access_token, user, plan);
      return { token: tok.access_token, user, plan, savedPath };
    }

    if (tok.error === "authorization_pending") {
      continue;
    }
    if (tok.error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (tok.error === "expired_token") {
      throw new Error("Device code expired; please run login again.");
    }
    if (tok.error === "access_denied") {
      throw new Error("Authorization was declined on GitHub.");
    }
    throw new Error(`GitHub OAuth error: ${tok.error || "unknown"} ${tok.error_description || ""}`.trim());
  }

  throw new Error("Device login timed out.");
}

export class CopilotAuthManager {
  private cachedSession: CopilotSession | null = null;
  private cachedForToken: string | null = null;
  private inFlight: Promise<CopilotSession> | null = null;

  constructor(private readonly logger?: ProxyLogger) {}

  getTokenSource(): TokenSource {
    const src = loadGitHubToken();
    if (!src) {
      throw new Error(
        "No GitHub Copilot token found. Run `bun run login` first (or set GITHUB_COPILOT_TOKEN).",
      );
    }
    return src;
  }

  async getSession(forceRefresh = false): Promise<CopilotSession> {
    const src = this.getTokenSource();
    const nowSec = Math.floor(Date.now() / 1000);

    if (
      !forceRefresh &&
      this.cachedSession &&
      this.cachedForToken === src.token &&
      this.cachedSession.expiresAt - nowSec > 120
    ) {
      return this.cachedSession;
    }

    if (this.inFlight && !forceRefresh) {
      return this.inFlight;
    }

    this.inFlight = this.exchangeToken(src.token).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async exchangeToken(githubToken: string): Promise<CopilotSession> {
    const res = await fetch(COPILOT_TOKEN_URL, {
      method: "GET",
      headers: {
        Authorization: `token ${githubToken}`,
        Accept: "application/json",
        ...COPILOT_BASE_HEADERS,
      },
    });
    const text = await res.text();
    let parsed: CopilotTokenApiResponse = {};
    try {
      parsed = JSON.parse(text) as CopilotTokenApiResponse;
    } catch {
      // keep empty
    }

    if (!res.ok || !parsed.token) {
      const detail = parsed.message || text.slice(0, 300) || res.statusText;
      throw new Error(`Failed to exchange Copilot session token (${res.status}): ${detail}`);
    }

    const apiBase = (parsed.endpoints?.api || DEFAULT_COPILOT_API_BASE).replace(/\/+$/, "");
    const session: CopilotSession = {
      token: parsed.token,
      expiresAt: parsed.expires_at ?? Math.floor(Date.now() / 1000) + 1500,
      apiBase,
    };

    this.cachedSession = session;
    this.cachedForToken = githubToken;
    const ttl = Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000));
    this.logger?.info(`[auth] refreshed Copilot session token apiBase=${apiBase} ttl=${ttl}s`);
    return session;
  }
}
