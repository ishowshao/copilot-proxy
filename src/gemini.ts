import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getOpaqueDir } from "./config";
import { normalizeModelId } from "./copilot";

type JsonObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// 1. Gemini Tool Schema Sanitization (for Copilot's Gemini/Vertex backend)
// ---------------------------------------------------------------------------

function pruneRequired(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) pruneRequired(item);
    return;
  }
  if (!isPlainObject(node)) return;

  if (Array.isArray(node.required)) {
    const props = isPlainObject(node.properties) ? node.properties : {};
    const kept = node.required.filter(
      (key) => typeof key !== "string" || Object.prototype.hasOwnProperty.call(props, key),
    );
    if (kept.length === 0) {
      delete node.required;
    } else {
      node.required = kept;
    }
  }

  for (const val of Object.values(node)) {
    pruneRequired(val);
  }
}

function tupleItemsSchema(prefix: unknown[]): JsonObject {
  const schemas = prefix.filter(isPlainObject);
  if (schemas.length === 0) return { type: "string" };
  if (schemas.length === 1) return schemas[0]!;
  // Deduplicate by JSON representation
  const seen = new Set<string>();
  const uniq: JsonObject[] = [];
  for (const s of schemas) {
    const k = JSON.stringify(s);
    if (!seen.has(k)) {
      seen.add(k);
      uniq.push(s);
    }
  }
  if (uniq.length === 1) return uniq[0]!;
  return { anyOf: uniq };
}

function flattenRootUnion(schema: JsonObject, key: "oneOf" | "anyOf", alts: unknown[]): void {
  const mergedProps: JsonObject = isPlainObject(schema.properties) ? { ...schema.properties } : {};
  for (const alt of alts) {
    if (!isPlainObject(alt)) continue;
    if (isPlainObject(alt.properties)) {
      for (const [propName, propSchema] of Object.entries(alt.properties)) {
        if (!(propName in mergedProps)) {
          mergedProps[propName] = propSchema;
        }
      }
    }
  }
  delete schema[key];
  schema.type = "object";
  schema.properties = mergedProps;
  delete schema.required;
}

function simplifyAnyOf(schema: JsonObject, alts: unknown[]): void {
  const branches = alts.filter(isPlainObject);
  if (branches.length === 0) {
    delete schema.anyOf;
    if (!schema.type) schema.type = "string";
    return;
  }

  let nullable = false;
  const nonNull: JsonObject[] = [];
  for (const b of branches) {
    if (b.type === "null") {
      nullable = true;
    } else {
      nonNull.push(b);
    }
  }

  // Any untyped branch (without type/enum/properties/$ref) -> drop union and type as string
  const hasUntyped = nonNull.some(
    (b) => !b.type && !b.enum && !b.properties && !b.$ref && !b.anyOf && !b.oneOf,
  );
  if (hasUntyped) {
    delete schema.anyOf;
    if (!schema.type) schema.type = "string";
    return;
  }

  // If all non-null branches share one primitive/object type, merge them
  const types = new Set(nonNull.map((b) => (typeof b.type === "string" ? b.type : "")));
  if (nonNull.length > 1 && types.size === 1) {
    const singleType = [...types][0];
    if (singleType === "string") {
      const merged: JsonObject = { type: "string" };
      const enums: string[] = [];
      for (const b of nonNull) {
        if (Array.isArray(b.enum)) {
          for (const e of b.enum) {
            if (typeof e === "string" && !enums.includes(e)) enums.push(e);
          }
        }
      }
      if (enums.length > 0) merged.enum = enums;
      if (nullable) {
        schema.anyOf = [merged, { type: "null" }];
      } else {
        delete schema.anyOf;
        Object.assign(schema, merged);
      }
    } else if (singleType === "object") {
      const mergedProps: JsonObject = {};
      for (const b of nonNull) {
        if (isPlainObject(b.properties)) {
          Object.assign(mergedProps, b.properties);
        }
      }
      const merged: JsonObject = { type: "object", properties: mergedProps };
      if (nullable) {
        schema.anyOf = [merged, { type: "null" }];
      } else {
        delete schema.anyOf;
        Object.assign(schema, merged);
      }
    }
  }
}

function shapeSchemaForGemini(schema: JsonObject, isRoot: boolean): void {
  // Recurse children first
  for (const mapKey of ["properties", "patternProperties", "$defs", "definitions"]) {
    const container = schema[mapKey];
    if (isPlainObject(container)) {
      for (const child of Object.values(container)) {
        if (isPlainObject(child)) shapeSchemaForGemini(child, false);
      }
    }
  }
  for (const subKey of ["items", "additionalProperties", "not", "contains"]) {
    const child = schema[subKey];
    if (isPlainObject(child)) shapeSchemaForGemini(child, false);
  }
  for (const listKey of ["anyOf", "oneOf", "allOf", "prefixItems", "items"]) {
    const list = schema[listKey];
    if (Array.isArray(list)) {
      for (const child of list) {
        if (isPlainObject(child)) shapeSchemaForGemini(child, false);
      }
    }
  }

  // Tuple arrays: prefixItems or array-valued items -> single items schema
  const tuple = Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : Array.isArray(schema.items)
      ? schema.items
      : null;
  if ("prefixItems" in schema || tuple !== null) {
    delete schema.prefixItems;
    if (!isPlainObject(schema.items)) {
      schema.items = tuple ? tupleItemsSchema(tuple) : { type: "string" };
      if (isPlainObject(schema.items)) {
        shapeSchemaForGemini(schema.items, false);
      }
    }
    if (!schema.type) schema.type = "array";
  }

  // Array with no items
  if (schema.type === "array" && schema.items === undefined) {
    schema.items = { type: "string" };
  }

  // Enum on array -> move to items.enum if all strings, else drop
  if ("enum" in schema && schema.type === "array") {
    if (
      Array.isArray(schema.enum) &&
      schema.enum.every((item) => typeof item === "string")
    ) {
      if (!isPlainObject(schema.items)) {
        schema.items = { type: "string" };
      }
      const items = schema.items as JsonObject;
      if (items.enum === undefined && (items.type === undefined || items.type === "string")) {
        items.enum = schema.enum;
        if (items.type === undefined) items.type = "string";
      }
    }
    delete schema.enum;
  }

  // Unions
  if (isRoot && Array.isArray(schema.oneOf)) {
    flattenRootUnion(schema, "oneOf", schema.oneOf);
  } else if (Array.isArray(schema.anyOf)) {
    if (isRoot && schema.type === undefined) {
      flattenRootUnion(schema, "anyOf", schema.anyOf);
    } else {
      simplifyAnyOf(schema, schema.anyOf);
    }
  }

  // Object with no properties -> add empty properties {}
  if (schema.type === "object" && !isPlainObject(schema.properties)) {
    schema.properties = {};
  }
}

export function sanitizeGeminiTools(body: JsonObject): void {
  if (!Array.isArray(body.tools)) return;

  const seenNames = new Set<string>();
  const kept: unknown[] = [];

  for (const tool of body.tools) {
    if (!isPlainObject(tool)) {
      kept.push(tool);
      continue;
    }
    const fn = isPlainObject(tool.function) ? tool.function : tool;
    const name = typeof fn.name === "string" ? fn.name : "";
    if (name) {
      if (seenNames.has(name)) continue;
      seenNames.add(name);
    }

    for (const schemaKey of ["parameters", "input_schema"]) {
      const root = fn[schemaKey];
      if (isPlainObject(root)) {
        shapeSchemaForGemini(root, true);
        pruneRequired(root);
      }
    }
    kept.push(tool);
  }

  body.tools = kept;
}

// ---------------------------------------------------------------------------
// 2. Copilot Sealed Reasoning (reasoning_opaque) Cache & Injection
// ---------------------------------------------------------------------------

function opaqueScope(modelId: string): string {
  const norm = normalizeModelId(modelId).toLowerCase();
  if (norm.startsWith("gemini-4-")) return "family:gemini-4";
  return norm;
}

export class OpaqueReasoningStore {
  private memory = new Map<string, string>();
  private readonly dir: string | null;

  constructor(persistDir: string | null = getOpaqueDir()) {
    this.dir = persistDir;
  }

  private key(modelId: string, toolCallId: string): string {
    const raw = `${opaqueScope(modelId)}\0${toolCallId}`;
    return createHash("sha256").update(raw).digest("base64url").slice(0, 24);
  }

  set(modelId: string, toolCallId: string, opaque: string): void {
    if (!toolCallId || !opaque || opaque.length > 1024 * 1024) return;
    const k = this.key(modelId, toolCallId);
    if (this.memory.get(k) === opaque) return;
    this.memory.set(k, opaque);
    // Bound in-memory cache
    if (this.memory.size > 4096) {
      const oldest = this.memory.keys().next().value;
      if (oldest) this.memory.delete(oldest);
    }
    if (this.dir) {
      try {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(this.dir, k), opaque, { mode: 0o600 });
      } catch {
        // ignore disk errors
      }
    }
  }

  get(modelId: string, toolCallId: string): string | undefined {
    if (!toolCallId) return undefined;
    const k = this.key(modelId, toolCallId);
    const hit = this.memory.get(k);
    if (hit) return hit;
    if (this.dir) {
      const file = join(this.dir, k);
      if (existsSync(file)) {
        try {
          const val = readFileSync(file, "utf8");
          if (val) {
            this.memory.set(k, val);
            return val;
          }
        } catch {
          // ignore
        }
      }
    }
    return undefined;
  }

  injectIntoMessages(body: JsonObject, modelId: string): number {
    if (!Array.isArray(body.messages)) return 0;
    let injectedCount = 0;
    for (const msg of body.messages) {
      if (!isPlainObject(msg) || msg.role !== "assistant") continue;
      if (typeof msg.reasoning_opaque === "string" && msg.reasoning_opaque.length > 0) continue;
      if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) continue;

      for (const call of msg.tool_calls) {
        if (!isPlainObject(call) || typeof call.id !== "string") continue;
        const opaque = this.get(modelId, call.id);
        if (opaque) {
          msg.reasoning_opaque = opaque;
          injectedCount++;
          break;
        }
      }
    }
    return injectedCount;
  }
}

export interface ChatMetrics {
  chunks: number;
  contentChars: number;
  reasoningChars: number;
  reasoningMapped: boolean;
  opaqueSeen: boolean;
  opaqueSaved: number;
  toolNames: string[];
  finishReason?: string;
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
}

function parseUsageInto(usage: unknown, metrics: ChatMetrics): void {
  if (!isPlainObject(usage)) return;
  if (typeof usage.prompt_tokens === "number") metrics.promptTokens = usage.prompt_tokens;
  if (typeof usage.completion_tokens === "number") metrics.completionTokens = usage.completion_tokens;
  if (typeof usage.reasoning_tokens === "number") metrics.reasoningTokens = usage.reasoning_tokens;
  if (isPlainObject(usage.prompt_tokens_details)) {
    if (typeof usage.prompt_tokens_details.cached_tokens === "number") {
      metrics.cachedTokens = usage.prompt_tokens_details.cached_tokens;
    }
  }
  if (isPlainObject(usage.completion_tokens_details)) {
    if (typeof usage.completion_tokens_details.reasoning_tokens === "number") {
      metrics.reasoningTokens = usage.completion_tokens_details.reasoning_tokens;
    }
  }
}

export class StreamOpaqueTracker {
  private opaque = "";
  private callIds = new Set<string>();
  private savedCallIds = new Set<string>();
  readonly metrics: ChatMetrics = {
    chunks: 0,
    contentChars: 0,
    reasoningChars: 0,
    reasoningMapped: false,
    opaqueSeen: false,
    opaqueSaved: 0,
    toolNames: [],
  };

  constructor(
    private readonly modelId: string,
    private readonly store: OpaqueReasoningStore,
  ) {}

  observeChunk(chunk: JsonObject): void {
    this.metrics.chunks++;
    parseUsageInto(chunk.usage, this.metrics);

    const choices = chunk.choices;
    if (!Array.isArray(choices)) return;

    for (const choice of choices) {
      if (!isPlainObject(choice)) continue;
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        this.metrics.finishReason = choice.finish_reason;
      }
      const delta = isPlainObject(choice.delta) ? choice.delta : null;
      if (!delta) continue;

      if (typeof delta.content === "string") {
        this.metrics.contentChars += delta.content.length;
      }
      if (typeof delta.reasoning_text === "string") {
        this.metrics.reasoningChars += delta.reasoning_text.length;
      } else if (typeof delta.reasoning_content === "string") {
        this.metrics.reasoningChars += delta.reasoning_content.length;
      }

      if (typeof delta.reasoning_opaque === "string" && delta.reasoning_opaque.length > 0) {
        this.opaque = delta.reasoning_opaque;
        this.metrics.opaqueSeen = true;
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          if (!isPlainObject(call)) continue;
          if (typeof call.id === "string" && call.id.length > 0) {
            this.callIds.add(call.id);
          }
          if (isPlainObject(call.function) && typeof call.function.name === "string" && call.function.name) {
            this.metrics.toolNames.push(call.function.name);
          }
        }
      }
    }

    if (this.opaque && this.callIds.size > 0) {
      for (const id of this.callIds) {
        if (!this.savedCallIds.has(id)) {
          this.store.set(this.modelId, id, this.opaque);
          this.savedCallIds.add(id);
          this.metrics.opaqueSaved = this.savedCallIds.size;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Response & SSE Normalization (reasoning_text -> reasoning_content, object)
// ---------------------------------------------------------------------------

export function transformChatCompletionResponse(
  obj: JsonObject,
  modelId: string,
  opaqueStore: OpaqueReasoningStore,
  outMetrics?: ChatMetrics,
): JsonObject {
  const metrics: ChatMetrics = outMetrics ?? {
    chunks: 1,
    contentChars: 0,
    reasoningChars: 0,
    reasoningMapped: false,
    opaqueSeen: false,
    opaqueSaved: 0,
    toolNames: [],
  };
  parseUsageInto(obj.usage, metrics);

  if (!Array.isArray(obj.choices)) return obj;

  for (const choice of obj.choices) {
    if (!isPlainObject(choice)) continue;
    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      metrics.finishReason = choice.finish_reason;
    }
    if (!isPlainObject(choice.message)) continue;
    const msg = choice.message;

    if (typeof msg.content === "string") {
      metrics.contentChars += msg.content.length;
    }
    if (typeof msg.reasoning_opaque === "string" && msg.reasoning_opaque.length > 0) {
      metrics.opaqueSeen = true;
    }

    // Record reasoning_opaque for tool calls
    if (Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        if (!isPlainObject(call)) continue;
        if (isPlainObject(call.function) && typeof call.function.name === "string" && call.function.name) {
          metrics.toolNames.push(call.function.name);
        }
        if (
          typeof msg.reasoning_opaque === "string" &&
          msg.reasoning_opaque.length > 0 &&
          typeof call.id === "string" &&
          call.id.length > 0
        ) {
          opaqueStore.set(modelId, call.id, msg.reasoning_opaque);
          metrics.opaqueSaved++;
        }
      }
    }

    // Map Copilot's reasoning_text -> OpenAI-compat reasoning_content (for tinker)
    if (typeof msg.reasoning_text === "string") {
      metrics.reasoningChars += msg.reasoning_text.length;
      if (msg.reasoning_content === undefined) {
        msg.reasoning_content = msg.reasoning_text;
        metrics.reasoningMapped = true;
      }
    } else if (typeof msg.reasoning_content === "string") {
      metrics.reasoningChars += msg.reasoning_content.length;
    }
  }

  return obj;
}

export function transformSseLine(
  line: string,
  tracker: StreamOpaqueTracker,
): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return line;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return line;

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return line;
  }
  if (!isPlainObject(parsed)) return line;

  tracker.observeChunk(parsed);

  let changed = false;

  // Copilot sometimes omits top-level "object": "chat.completion.chunk"
  if (Array.isArray(parsed.choices) && !("object" in parsed)) {
    parsed.object = "chat.completion.chunk";
    changed = true;
  }

  // Map Copilot's delta.reasoning_text -> delta.reasoning_content
  if (Array.isArray(parsed.choices)) {
    for (const choice of parsed.choices) {
      if (!isPlainObject(choice) || !isPlainObject(choice.delta)) continue;
      const delta = choice.delta;
      if (typeof delta.reasoning_text === "string" && delta.reasoning_content === undefined) {
        delta.reasoning_content = delta.reasoning_text;
        tracker.metrics.reasoningMapped = true;
        changed = true;
      }
    }
  }

  if (!changed) return line;
  return `data: ${JSON.stringify(parsed)}`;
}
