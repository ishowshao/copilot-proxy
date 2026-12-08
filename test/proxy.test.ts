import { describe, expect, test } from "bun:test";
import { detectInitiator, isGeminiModel, normalizeModelId } from "../src/copilot";
import {
  OpaqueReasoningStore,
  StreamOpaqueTracker,
  sanitizeGeminiTools,
  transformChatCompletionResponse,
  transformSseLine,
} from "../src/gemini";
import { createProxyHandler } from "../src/server";

describe("copilot helpers", () => {
  test("normalizeModelId strips optional copilot/ prefix", () => {
    expect(normalizeModelId("copilot/gemini-4-neon")).toBe("gemini-4-neon");
    expect(normalizeModelId("gemini-4-neon")).toBe("gemini-4-neon");
  });

  test("isGeminiModel detects Gemini models", () => {
    expect(isGeminiModel("gemini-4-neon")).toBe(true);
    expect(isGeminiModel("copilot/gemini-4-neon")).toBe(true);
    expect(isGeminiModel("claude-sonnet-5.5")).toBe(false);
  });

  test("detectInitiator distinguishes user turns from agent tool follow-ups", () => {
    expect(
      detectInitiator({
        messages: [{ role: "user", content: "hello" }],
      }),
    ).toBe("user");

    expect(
      detectInitiator({
        messages: [
          { role: "user", content: "run ls" },
          { role: "assistant", tool_calls: [{ id: "call_1" }] },
          { role: "tool", tool_call_id: "call_1", content: "file.ts" },
        ],
      }),
    ).toBe("agent");

    expect(
      detectInitiator({
        messages: [
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
          },
        ],
      }),
    ).toBe("agent");

    expect(detectInitiator({ input: "hi" })).toBe("user");
    expect(detectInitiator({ input: [{ role: "assistant", content: "ok" }] })).toBe("agent");
  });
});

describe("Gemini tool schema sanitization", () => {
  test("deduplicates tools, prunes invalid required, fixes empty objects/arrays/tuples/root unions", () => {
    const body: Record<string, unknown> = {
      model: "gemini-4-neon",
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string" },
                meta: { type: "object" },
                tags: { type: "array", enum: ["a", "b"] },
                coords: { prefixItems: [{ type: "number" }, { type: "number" }] },
                untypedArr: { type: "array" },
              },
              required: ["path", "ghost_field"],
            },
          },
        },
        {
          // duplicate name -> dropped
          type: "function",
          function: {
            name: "read_file",
            parameters: { type: "object", properties: {} },
          },
        },
        {
          type: "function",
          function: {
            name: "union_tool",
            parameters: {
              oneOf: [
                { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
                { type: "object", properties: { b: { type: "number" } }, required: ["b"] },
              ],
            },
          },
        },
      ],
    };

    sanitizeGeminiTools(body);
    const tools = body.tools as Array<{ function: { name: string; parameters: Record<string, unknown> } }>;
    expect(tools).toHaveLength(2);

    const readParams = tools[0]!.function.parameters;
    expect(readParams.required).toEqual(["path"]);

    const props = readParams.properties as Record<string, Record<string, unknown>>;
    expect(props.meta).toEqual({ type: "object", properties: {} });
    expect(props.tags).toEqual({ type: "array", items: { type: "string", enum: ["a", "b"] } });
    expect(props.coords).toEqual({ type: "array", items: { type: "number" } });
    expect(props.untypedArr).toEqual({ type: "array", items: { type: "string" } });

    const unionParams = tools[1]!.function.parameters;
    expect(unionParams.type).toBe("object");
    expect(unionParams.oneOf).toBeUndefined();
    expect(unionParams.required).toBeUndefined();
    expect(Object.keys(unionParams.properties as Record<string, unknown>).sort()).toEqual(["a", "b"]);
  });
});

describe("reasoning_opaque and SSE normalization", () => {
  test("captures reasoning_opaque from SSE stream and injects on next turn", () => {
    const store = new OpaqueReasoningStore(null);
    const tracker = new StreamOpaqueTracker("gemini-4-neon", store);

    const line1 = transformSseLine(
      `data: {"id":"c1","model":"gemini-4-neon","choices":[{"index":0,"delta":{"role":"assistant","reasoning_text":"thinking...","reasoning_opaque":"sig_abc"}}]}`,
      tracker,
    );
    const parsed1 = JSON.parse(line1.slice("data: ".length));
    expect(parsed1.object).toBe("chat.completion.chunk");
    expect(parsed1.choices[0].delta.reasoning_content).toBe("thinking...");
    expect(parsed1.choices[0].delta.reasoning_text).toBe("thinking...");

    transformSseLine(
      `data: {"id":"c1","model":"gemini-4-neon","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_42","type":"function","function":{"name":"ls","arguments":"{}"}}]}}]}`,
      tracker,
    );

    // Keep comments and [DONE] unchanged
    expect(transformSseLine(": keepalive", tracker)).toBe(": keepalive");
    expect(transformSseLine("data: [DONE]", tracker)).toBe("data: [DONE]");

    // Next turn on gemini-4-neon (or sibling gemini-4-hydrogen) gets reasoning_opaque injected
    const nextReq: Record<string, unknown> = {
      model: "gemini-4-neon",
      messages: [
        { role: "user", content: "list files" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_42", type: "function", function: { name: "ls", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_42", content: "README.md" },
      ],
    };

    const injected = store.injectIntoMessages(nextReq, "gemini-4-neon");
    expect(injected).toBe(1);
    const assistantMsg = (nextReq.messages as Array<Record<string, unknown>>)[1]!;
    expect(assistantMsg.reasoning_opaque).toBe("sig_abc");
    expect(tracker.metrics.opaqueSeen).toBe(true);
    expect(tracker.metrics.opaqueSaved).toBe(1);
    expect(tracker.metrics.reasoningMapped).toBe(true);
    expect(tracker.metrics.toolNames).toEqual(["ls"]);
  });

  test("transformChatCompletionResponse maps reasoning_text and records opaque", () => {
    const store = new OpaqueReasoningStore(null);
    const resObj = transformChatCompletionResponse(
      {
        id: "c2",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "done",
              reasoning_text: "step by step",
              reasoning_opaque: "sig_xyz",
              tool_calls: [{ id: "call_99", type: "function", function: { name: "ok", arguments: "{}" } }],
            },
          },
        ],
      },
      "gemini-4-neon",
      store,
    );

    const msg = (resObj.choices as Array<{ message: Record<string, unknown> }>)[0]!.message;
    expect(msg.reasoning_content).toBe("step by step");
    expect(store.get("gemini-4-neon", "call_99")).toBe("sig_xyz");
  });

  test("proxy handler end-to-end SSE streaming roundtrip", async () => {
    const sentBodies: string[] = [];
    const sentInitiators: string[] = [];
    const opaqueStore = new OpaqueReasoningStore(null);

    const fakeClient = {
      async post(_path: string, bodyString: string, opts: { initiator: string }) {
        sentBodies.push(bodyString);
        sentInitiators.push(opts.initiator);
        const ssePayload = [
          `data: {"id":"c1","model":"gemini-4-neon","choices":[{"index":0,"delta":{"role":"assistant","reasoning_text":"plan","reasoning_opaque":"opaque_1"}}]}`,
          `data: {"id":"c1","model":"gemini-4-neon","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"ping","arguments":"{}"}}]}}]}`,
          `data: [DONE]`,
          "",
        ].join("\n");
        return new Response(ssePayload, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    };

    const handler = createProxyHandler({
      client: fakeClient as never,
      opaqueStore,
    });

    // Turn 1: user turn
    const res1 = await handler(
      new Request("http://127.0.0.1:4141/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "copilot/gemini-4-neon",
          stream: true,
          messages: [{ role: "user", content: "ping" }],
        }),
      }),
    );
    expect(res1.status).toBe(200);
    const text1 = await res1.text();
    expect(text1).toContain('"object":"chat.completion.chunk"');
    expect(text1).toContain('"reasoning_content":"plan"');
    expect(sentInitiators[0]).toBe("user");
    expect(JSON.parse(sentBodies[0]!).model).toBe("gemini-4-neon");

    // Turn 2: agent tool follow-up turn -> should get initiator=agent AND reasoning_opaque injected
    const res2 = await handler(
      new Request("http://127.0.0.1:4141/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-neon",
          stream: true,
          messages: [
            { role: "user", content: "ping" },
            {
              role: "assistant",
              tool_calls: [{ id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } }],
            },
            { role: "tool", tool_call_id: "call_1", content: "pong" },
          ],
        }),
      }),
    );
    expect(res2.status).toBe(200);
    await res2.text();
    expect(sentInitiators[1]).toBe("agent");
    const sent2 = JSON.parse(sentBodies[1]!);
    expect(sent2.messages[1].reasoning_opaque).toBe("opaque_1");
  });
});
