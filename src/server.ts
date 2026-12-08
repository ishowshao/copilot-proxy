import { CopilotAuthManager } from "./auth";
import {
  CopilotClient,
  detectInitiator,
  hasVisionContent,
  isGeminiModel,
  normalizeModelId,
} from "./copilot";
import {
  type ChatMetrics,
  OpaqueReasoningStore,
  StreamOpaqueTracker,
  sanitizeGeminiTools,
  transformChatCompletionResponse,
  transformSseLine,
} from "./gemini";
import { ProxyLogger } from "./logger";

export interface ProxyServerOptions {
  host?: string;
  port?: number;
  verbose?: boolean;
  logger?: ProxyLogger;
  auth?: CopilotAuthManager;
  client?: CopilotClient;
  opaqueStore?: OpaqueReasoningStore;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Requested-With",
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

function errorResponse(message: string, status = 500, type = "proxy_error"): Response {
  return jsonResponse(
    {
      error: {
        message,
        type,
      },
    },
    status,
  );
}

function formatChatMetrics(m: ChatMetrics): string {
  const parts: string[] = [];
  if (m.finishReason) parts.push(`finish=${m.finishReason}`);
  parts.push(`chunks=${m.chunks}`);

  const tokParts: string[] = [];
  if (m.promptTokens !== undefined) tokParts.push(`prompt=${m.promptTokens}`);
  if (m.cachedTokens !== undefined) tokParts.push(`cached=${m.cachedTokens}`);
  if (m.completionTokens !== undefined) tokParts.push(`comp=${m.completionTokens}`);
  if (m.reasoningTokens !== undefined) tokParts.push(`reason=${m.reasoningTokens}`);
  if (tokParts.length > 0) parts.push(`tokens(${tokParts.join(" ")})`);

  parts.push(
    `chars(content=${m.contentChars} reason=${m.reasoningChars} mapped=${m.reasoningMapped})`,
  );
  parts.push(`opaque(seen=${m.opaqueSeen} saved=${m.opaqueSaved})`);
  if (m.toolNames.length > 0) {
    parts.push(`tools=[${m.toolNames.join(",")}]`);
  }
  return parts.join(" ");
}

function createSseTransformStream(
  modelId: string,
  opaqueStore: OpaqueReasoningStore,
  onComplete?: (metrics: ChatMetrics) => void,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const tracker = new StreamOpaqueTracker(modelId, opaqueStore);
  let buffer = "";

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const hasCR = line.endsWith("\r");
        if (hasCR) line = line.slice(0, -1);

        const out = transformSseLine(line, tracker);
        controller.enqueue(encoder.encode(out + (hasCR ? "\r\n" : "\n")));
        newlineIdx = buffer.indexOf("\n");
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        const out = transformSseLine(buffer, tracker);
        controller.enqueue(encoder.encode(out));
        buffer = "";
      }
      onComplete?.(tracker.metrics);
    },
  });
}

function createPassthroughTapStream(
  onComplete: (bytes: number, chunks: number) => void,
): TransformStream<Uint8Array, Uint8Array> {
  let bytes = 0;
  let chunks = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      chunks++;
      controller.enqueue(chunk);
    },
    flush() {
      onComplete(bytes, chunks);
    },
  });
}

export function createProxyHandler(options: ProxyServerOptions = {}) {
  const logger =
    options.logger ??
    new ProxyLogger({
      stdout: options.verbose ?? false,
      filePath: options.verbose === undefined ? null : undefined,
    });
  const auth = options.auth ?? new CopilotAuthManager(logger);
  const client = options.client ?? new CopilotClient(auth, logger);
  const opaqueStore = options.opaqueStore ?? new OpaqueReasoningStore();
  let reqSeq = 0;

  return async function handleRequest(req: Request): Promise<Response> {
    const start = Date.now();
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (req.method === "GET" && path === "/health") {
      return jsonResponse({ status: "ok" });
    }

    if (req.method === "GET" && path === "/quota") {
      const id = ++reqSeq;
      try {
        const quota = await client.getQuota();
        logger.info(`[#${id}] GET /quota 200 (${Date.now() - start}ms)`);
        return jsonResponse(quota);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[#${id}] GET /quota 502 (${Date.now() - start}ms) error=${msg}`);
        return errorResponse(msg, 502);
      }
    }

    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      const id = ++reqSeq;
      try {
        const rawModels = await client.listModels();
        const data = rawModels
          .filter((m) => !m.capabilities?.type || m.capabilities.type === "chat")
          .map((m) => ({
            id: m.id,
            object: "model",
            created: 0,
            owned_by: m.vendor || "copilot",
            display_name: m.name || m.id,
            supported_endpoints: m.supported_endpoints,
            context_length: m.capabilities?.limits?.max_context_window_tokens,
            max_input_tokens: m.capabilities?.limits?.max_prompt_tokens,
            max_output_tokens: m.capabilities?.limits?.max_output_tokens,
            reasoning_levels: m.capabilities?.supports?.reasoning_effort,
          }));
        logger.info(`[#${id}] GET ${path} 200 count=${data.length} (${Date.now() - start}ms)`);
        return jsonResponse({ object: "list", data });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[#${id}] GET ${path} 502 (${Date.now() - start}ms) error=${msg}`);
        return errorResponse(msg, 502);
      }
    }

    if (
      req.method === "POST" &&
      (path === "/v1/chat/completions" || path === "/chat/completions")
    ) {
      const id = ++reqSeq;
      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        logger.warn(`[#${id}] POST ${path} 400 invalid JSON body`);
        return errorResponse("Invalid JSON request body", 400, "invalid_request_error");
      }

      const rawModel = typeof body.model === "string" ? body.model : "";
      if (!rawModel) {
        logger.warn(`[#${id}] POST ${path} 400 missing model`);
        return errorResponse("Missing required field: model", 400, "invalid_request_error");
      }

      const modelId = normalizeModelId(rawModel);
      body.model = modelId;

      const initiator = detectInitiator(body);
      const isGemini = isGeminiModel(modelId);
      if (isGemini) {
        sanitizeGeminiTools(body);
      }
      const opaqueIn = opaqueStore.injectIntoMessages(body, modelId);

      const bodyString = JSON.stringify(body);
      const vision = hasVisionContent(bodyString);
      const msgCount = Array.isArray(body.messages) ? body.messages.length : 0;
      const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
      const reqStream = body.stream === true;
      const effort =
        typeof body.reasoning_effort === "string" ? ` effort=${body.reasoning_effort}` : "";

      logger.info(
        `[#${id} -->] POST ${path} model=${modelId} stream=${reqStream} initiator=${initiator}${effort} msgs=${msgCount} tools=${toolCount} vision=${vision} opaque_in=${opaqueIn} bytes=${bodyString.length}`,
      );

      try {
        const upstream = await client.post("/chat/completions", bodyString, {
          modelId,
          initiator,
          vision,
          signal: req.signal,
        });

        const ttfb = Date.now() - start;
        const contentType = upstream.headers.get("content-type") || "application/json";
        const isSse = contentType.toLowerCase().includes("text/event-stream");

        if (!upstream.ok) {
          const errText = await upstream.text();
          logger.error(
            `[#${id} <--] ${upstream.status} model=${modelId} ttfb=${ttfb}ms error=${errText.slice(0, 400).replace(/\s+/g, " ")}`,
          );
          return new Response(errText, {
            status: upstream.status,
            headers: {
              "Content-Type": contentType,
              ...CORS_HEADERS,
            },
          });
        }

        if (isSse && upstream.body) {
          const transformed = upstream.body.pipeThrough(
            createSseTransformStream(modelId, opaqueStore, (metrics) => {
              const total = Date.now() - start;
              logger.info(
                `[#${id} <--] ${upstream.status} model=${modelId} stream=true ttfb=${ttfb}ms total=${total}ms ${formatChatMetrics(metrics)}`,
              );
            }),
          );
          return new Response(transformed, {
            status: upstream.status,
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              ...CORS_HEADERS,
            },
          });
        }

        const text = await upstream.text();
        const total = Date.now() - start;
        try {
          const json = JSON.parse(text) as Record<string, unknown>;
          const metrics: ChatMetrics = {
            chunks: 1,
            contentChars: 0,
            reasoningChars: 0,
            reasoningMapped: false,
            opaqueSeen: false,
            opaqueSaved: 0,
            toolNames: [],
          };
          const transformed = transformChatCompletionResponse(json, modelId, opaqueStore, metrics);
          logger.info(
            `[#${id} <--] ${upstream.status} model=${modelId} stream=false ttfb=${ttfb}ms total=${total}ms ${formatChatMetrics(metrics)}`,
          );
          return jsonResponse(transformed, upstream.status);
        } catch {
          logger.warn(
            `[#${id} <--] ${upstream.status} model=${modelId} stream=false ttfb=${ttfb}ms total=${total}ms non-JSON response bytes=${text.length}`,
          );
          return new Response(text, {
            status: upstream.status,
            headers: { "Content-Type": contentType, ...CORS_HEADERS },
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[#${id} <--] 502 model=${modelId} elapsed=${Date.now() - start}ms error=${msg}`);
        return errorResponse(msg, 502);
      }
    }

    if (req.method === "POST" && (path === "/v1/responses" || path === "/responses")) {
      const id = ++reqSeq;
      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        logger.warn(`[#${id}] POST ${path} 400 invalid JSON body`);
        return errorResponse("Invalid JSON request body", 400, "invalid_request_error");
      }

      const rawModel = typeof body.model === "string" ? body.model : "";
      if (!rawModel) {
        logger.warn(`[#${id}] POST ${path} 400 missing model`);
        return errorResponse("Missing required field: model", 400, "invalid_request_error");
      }
      const modelId = normalizeModelId(rawModel);
      body.model = modelId;

      const initiator = detectInitiator(body);
      const bodyString = JSON.stringify(body);
      const vision = hasVisionContent(bodyString);
      const inputItems = Array.isArray(body.input) ? body.input.length : typeof body.input === "string" ? 1 : 0;
      const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;

      logger.info(
        `[#${id} -->] POST ${path} model=${modelId} stream=${body.stream === true} initiator=${initiator} input_items=${inputItems} tools=${toolCount} vision=${vision} bytes=${bodyString.length}`,
      );

      try {
        const upstream = await client.post("/responses", bodyString, {
          modelId,
          initiator,
          vision,
          signal: req.signal,
        });
        const ttfb = Date.now() - start;
        const contentType = upstream.headers.get("content-type") || "application/json";
        const isSse = contentType.toLowerCase().includes("text/event-stream");

        if (!upstream.ok) {
          const errText = await upstream.text();
          logger.error(
            `[#${id} <--] ${upstream.status} model=${modelId} ttfb=${ttfb}ms error=${errText.slice(0, 400).replace(/\s+/g, " ")}`,
          );
          return new Response(errText, {
            status: upstream.status,
            headers: { "Content-Type": contentType, ...CORS_HEADERS },
          });
        }

        if (upstream.body) {
          const tapped = upstream.body.pipeThrough(
            createPassthroughTapStream((bytes, chunks) => {
              const total = Date.now() - start;
              logger.info(
                `[#${id} <--] ${upstream.status} model=${modelId} stream=${isSse} ttfb=${ttfb}ms total=${total}ms chunks=${chunks} bytes=${bytes}`,
              );
            }),
          );
          return new Response(tapped, {
            status: upstream.status,
            headers: {
              "Content-Type": contentType,
              ...(isSse ? { "Cache-Control": "no-cache", Connection: "keep-alive" } : {}),
              ...CORS_HEADERS,
            },
          });
        }

        logger.info(`[#${id} <--] ${upstream.status} model=${modelId} ttfb=${ttfb}ms empty body`);
        return new Response(null, {
          status: upstream.status,
          headers: { "Content-Type": contentType, ...CORS_HEADERS },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[#${id} <--] 502 model=${modelId} elapsed=${Date.now() - start}ms error=${msg}`);
        return errorResponse(msg, 502);
      }
    }

    logger.warn(`[404] ${req.method} ${path}`);
    return errorResponse(`Not found: ${req.method} ${path}`, 404, "not_found");
  };
}

export function startProxyServer(options: ProxyServerOptions = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4141;
  const fetchHandler = createProxyHandler(options);

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 255, // allow long reasoning streams
    fetch: fetchHandler,
  });

  return server;
}
