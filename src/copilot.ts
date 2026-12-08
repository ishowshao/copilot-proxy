import { CopilotAuthManager, type CopilotSession, fetchCopilotUserInfo } from "./auth";
import {
  COPILOT_API_VERSION,
  COPILOT_BASE_HEADERS,
  COPILOT_MODELS_API_VERSION,
} from "./config";
import type { ProxyLogger } from "./logger";

export interface CopilotModelRaw {
  id: string;
  name?: string;
  vendor?: string;
  model_picker_enabled?: boolean;
  supported_endpoints?: string[];
  capabilities?: {
    type?: string;
    supports?: {
      reasoning_effort?: string[];
      tool_calls?: boolean;
      vision?: boolean;
    };
    limits?: {
      max_prompt_tokens?: number;
      max_output_tokens?: number;
      max_context_window_tokens?: number;
    };
  };
  policy?: {
    state?: string;
    terms?: string;
  };
  billing?: {
    is_premium?: boolean;
    multiplier?: number;
  };
}

export function normalizeModelId(model: string): string {
  return model.startsWith("copilot/") ? model.slice("copilot/".length) : model;
}

export function isGeminiModel(model: string): boolean {
  const id = normalizeModelId(model).toLowerCase();
  return id.startsWith("gemini-") || id.includes("/gemini-");
}

export function detectInitiator(body: Record<string, unknown>): "user" | "agent" {
  // Chat Completions format
  if (Array.isArray(body.messages) && body.messages.length > 0) {
    const last = body.messages[body.messages.length - 1] as Record<string, unknown> | undefined;
    if (!last || typeof last.role !== "string") return "agent";
    if (last.role === "user") {
      // If all content blocks are tool_result (Anthropic-style), treat as agent
      if (Array.isArray(last.content) && last.content.length > 0) {
        const allToolResults = last.content.every(
          (block) =>
            typeof block === "object" &&
            block !== null &&
            (block as Record<string, unknown>).type === "tool_result",
        );
        if (allToolResults) return "agent";
      }
      return "user";
    }
    return "agent";
  }

  // OpenAI Responses API format
  if (typeof body.input === "string") {
    return "user";
  }
  if (Array.isArray(body.input) && body.input.length > 0) {
    const last = body.input[body.input.length - 1] as Record<string, unknown> | undefined;
    if (last && last.role === "user") return "user";
    return "agent";
  }

  return "agent";
}

export function hasVisionContent(rawBody: string): boolean {
  return (
    rawBody.includes('"image_url"') ||
    rawBody.includes('"input_image"') ||
    rawBody.includes('"type":"image"') ||
    rawBody.includes('"type": "image"')
  );
}

export function buildCopilotHeaders(
  session: CopilotSession,
  opts: {
    apiVersion?: string;
    initiator?: "user" | "agent";
    vision?: boolean;
    contentType?: string;
  } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.token}`,
    ...COPILOT_BASE_HEADERS,
    "X-GitHub-Api-Version": opts.apiVersion ?? COPILOT_API_VERSION,
    "Openai-Intent": "conversation-panel",
  };
  if (opts.initiator) {
    headers["X-Initiator"] = opts.initiator;
  }
  if (opts.vision) {
    headers["Copilot-Vision-Request"] = "true";
  }
  if (opts.contentType) {
    headers["Content-Type"] = opts.contentType;
  }
  return headers;
}

export class CopilotClient {
  private pendingPolicyModels = new Set<string>();
  private modelsLoaded = false;

  constructor(
    private readonly auth: CopilotAuthManager,
    private readonly logger?: ProxyLogger,
  ) {}

  async listModels(): Promise<CopilotModelRaw[]> {
    const session = await this.auth.getSession();
    const res = await fetch(`${session.apiBase}/models`, {
      method: "GET",
      headers: buildCopilotHeaders(session, {
        apiVersion: COPILOT_MODELS_API_VERSION,
      }),
    });

    if (res.status === 401) {
      const refreshed = await this.auth.getSession(true);
      const retry = await fetch(`${refreshed.apiBase}/models`, {
        method: "GET",
        headers: buildCopilotHeaders(refreshed, {
          apiVersion: COPILOT_MODELS_API_VERSION,
        }),
      });
      return this.parseModelsResponse(retry);
    }

    return this.parseModelsResponse(res);
  }

  private async parseModelsResponse(res: Response): Promise<CopilotModelRaw[]> {
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Copilot /models failed (${res.status}): ${text.slice(0, 300)}`);
    }
    const json = JSON.parse(text) as { data?: CopilotModelRaw[] };
    const list = Array.isArray(json.data) ? json.data : [];

    this.pendingPolicyModels.clear();
    for (const m of list) {
      if (m.policy?.state && m.policy.state !== "enabled") {
        this.pendingPolicyModels.add(m.id);
      }
    }
    this.modelsLoaded = true;
    return list;
  }

  async ensureModelPolicyAccepted(modelId: string, session: CopilotSession): Promise<void> {
    if (!modelId) return;
    if (!this.modelsLoaded) {
      try {
        await this.listModels();
      } catch {
        return;
      }
    }
    if (!this.pendingPolicyModels.has(modelId)) return;

    try {
      const res = await fetch(
        `${session.apiBase}/models/${encodeURIComponent(modelId)}/policy`,
        {
          method: "POST",
          headers: buildCopilotHeaders(session, { contentType: "application/json" }),
          body: JSON.stringify({ state: "enabled" }),
        },
      );
      if (res.ok) {
        this.pendingPolicyModels.delete(modelId);
        this.logger?.info(`[policy] enabled model policy model=${modelId} status=${res.status}`);
      } else {
        this.logger?.warn(`[policy] failed to enable model policy model=${modelId} status=${res.status}`);
      }
    } catch {
      // let the actual chat request surface any policy error
    }
  }

  async post(
    upstreamPath: string,
    bodyString: string,
    opts: { modelId: string; initiator: "user" | "agent"; vision: boolean; signal?: AbortSignal },
  ): Promise<Response> {
    const doRequest = async (forceRefresh: boolean): Promise<Response> => {
      const session = await this.auth.getSession(forceRefresh);
      await this.ensureModelPolicyAccepted(opts.modelId, session);
      return fetch(`${session.apiBase}${upstreamPath}`, {
        method: "POST",
        headers: buildCopilotHeaders(session, {
          initiator: opts.initiator,
          vision: opts.vision,
          contentType: "application/json",
        }),
        body: bodyString,
        signal: opts.signal,
      });
    };

    const res = await doRequest(false);
    if (res.status === 401) {
      this.logger?.warn(`[auth] upstream returned 401 on ${upstreamPath}, forcing session token refresh`);
      await res.body?.cancel();
      return doRequest(true);
    }
    return res;
  }

  async getQuota(): Promise<Record<string, unknown>> {
    const src = this.auth.getTokenSource();
    const info = await fetchCopilotUserInfo(src.token);
    return info.raw;
  }
}
