// Responses Lite transport for GPT-6 Codex models: the registry marks rows responsesLite,
// and the executor switches shape (input prefix, no reasoning summary, all_turns context)
// plus the x-openai-internal-codex-responses-lite header. Registry/level lookups are mocked
// so this tests the executor mechanics without depending on catalog data files.
import { afterEach, describe, expect, it, vi } from "vitest";

const LITE_REGISTRY = [
  { id: "gpt-6-sol", responsesLite: true },
  { id: "gpt-6.1-sol", responsesLite: true },
  { id: "gpt-6-luna", responsesLite: true },
  { id: "gpt-5.6-terra" },
];
const LITE_LEVELS = ["low", "medium", "high", "xhigh", "max"];

vi.mock("../../open-sse/config/providerModels.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getProviderModels: (alias) => alias === "cx" ? LITE_REGISTRY : actual.getProviderModels(alias),
  };
});

vi.mock("../../open-sse/providers/thinkingLevels.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getThinkingLevels: (provider, model) =>
      provider === "codex" && /^gpt-6/.test(String(model || "")) ? LITE_LEVELS : actual.getThinkingLevels(provider, model),
  };
});

const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
const proxyFetchModule = await import("../../open-sse/utils/proxyFetch.js");

const credentials = { connectionId: "fixture", accessToken: "fixture-token" };
afterEach(() => vi.restoreAllMocks());

describe("Codex Responses Lite transport", () => {
  it("sends a Lite model with the Lite header and reasoning shape", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-6.1-sol", {
      model: "gpt-6.1-sol", input: "hello", reasoning: { effort: "ultra" },
    }, true, credentials);
    const headers = executor.buildHeaders(credentials, true, null, "gpt-6.1-sol");

    expect(headers["x-openai-internal-codex-responses-lite"]).toBe("true");
    expect(body.reasoning).toEqual({ effort: "max", context: "all_turns" });
  });

  it("converts an ordinary Responses request to the Lite shape", () => {
    const executor = new CodexExecutor();
    const tool = { type: "function", name: "run", parameters: { type: "object", properties: {} } };
    const body = executor.transformRequest("gpt-6-sol", {
      model: "gpt-6-sol", input: "hello", instructions: "Do the task", tools: [tool],
    }, true, credentials);

    expect(body.instructions).toBe("");
    expect(body.tools).toBeNull();
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.reasoning).toEqual({ effort: "medium", context: "all_turns" });
    expect(body.input[0]).toEqual({ type: "additional_tools", role: "developer", tools: [tool] });
    expect(body.input[1]).toEqual({ type: "message", role: "developer", content: [{ type: "input_text", text: "Do the task" }] });
    expect(executor.buildHeaders(credentials, true, null, "gpt-6-sol")["x-openai-internal-codex-responses-lite"]).toBe("true");
  });

  it("keeps a native Responses Lite request intact", () => {
    const executor = new CodexExecutor();
    const input = [
      { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "run", parameters: { type: "object", properties: {} } }] },
      { type: "message", id: "msg_native", role: "developer", content: [{ type: "input_text", text: "Native instructions" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
    ];
    const body = executor.transformRequest("gpt-6-luna", {
      model: "gpt-6-luna", input: structuredClone(input), instructions: "", tools: null, parallel_tool_calls: false,
      reasoning: { effort: "high", context: "all_turns" },
    }, true, credentials);

    expect(body.instructions).toBe("");
    expect(body.tools).toBeNull();
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.input).toEqual(input);
    expect(body.reasoning).toEqual({ effort: "high", context: "all_turns" });
    expect(executor.buildHeaders(credentials, true, null, "gpt-6-luna")["x-openai-internal-codex-responses-lite"]).toBe("true");
  });

  it("clamps unsupported GPT-6 reasoning values to Codex's lowest supported level", () => {
    const body = new CodexExecutor().transformRequest("gpt-6-luna", {
      model: "gpt-6-luna", input: "hello", reasoning: { effort: "none" },
    }, true, credentials);

    expect(body.reasoning.effort).toBe("low");
    expect(body.reasoning.context).toBe("all_turns");
  });

  it("keeps the legacy transport for other models", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-5.6-terra", { model: "gpt-5.6-terra", input: "hello" }, true, credentials);

    expect(body.instructions).toBeTruthy();
    expect(body.input[0].type).not.toBe("additional_tools");
    expect(body.reasoning.context).toBeUndefined();
    expect(executor.buildHeaders(credentials, true, null, "gpt-5.6-terra")["x-openai-internal-codex-responses-lite"]).toBeUndefined();
  });

  it("sends the Lite shape and header in the actual outbound request", async () => {
    const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockResolvedValue({
      ok: true, status: 200, headers: new Map(),
    });
    await new CodexExecutor().execute({
      model: "gpt-6-luna",
      body: { model: "gpt-6-luna", input: "hello", instructions: "Do the task" },
      stream: true,
      credentials,
    });

    const [url, options] = fetchMock.mock.calls[0];
    const body = JSON.parse(options.body);
    expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(options.headers["x-openai-internal-codex-responses-lite"]).toBe("true");
    expect(body.model).toBe("gpt-6-luna");
    expect(body.instructions).toBe("");
    expect(body.input[0].type).toBe("additional_tools");
    expect(body.reasoning.context).toBe("all_turns");
  });

  it.each(["gpt-6-sol", "gpt-6-luna"])("keeps hosted web_search available on %s", async (model) => {
    const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockResolvedValue({
      ok: true, status: 200, headers: new Map(),
    });
    await new CodexExecutor().execute({
      model,
      body: {
        model, input: "Search the web", tools: [
          { type: "function", name: "run", parameters: { type: "object", properties: {} } },
          { type: "web_search" },
        ], tool_choice: "none",
      },
      stream: true, credentials,
    });
    const [, options] = fetchMock.mock.calls[0];
    const body = JSON.parse(options.body);
    expect(options.headers["x-openai-internal-codex-responses-lite"]).toBeUndefined();
    expect(body.tools).toEqual([
      { type: "function", name: "run", parameters: { type: "object", properties: {} } },
      { type: "web_search" },
    ]);
    expect(body.input.some(item => item.type === "additional_tools")).toBe(false);
    expect(body.tool_choice).toBe("none");
  });

  it("registers auto-injected hosted search", async () => {
    const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockResolvedValue({
      ok: true, status: 200, headers: new Map(),
    });
    await new CodexExecutor().execute({
      model: "gpt-6-sol",
      body: { model: "gpt-6-sol", input: "Search the web", _autoCodexWebSearch: true },
      stream: true, credentials,
    });
    const [, options] = fetchMock.mock.calls[0];
    const body = JSON.parse(options.body);
    expect(options.headers["x-openai-internal-codex-responses-lite"]).toBeUndefined();
    expect(body.tools).toEqual([{ type: "web_search" }]);
    expect(body.input.some(item => item.type === "additional_tools")).toBe(false);
  });

  it("moves hosted search out of a native Lite prefix", async () => {
    const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockResolvedValue({ ok: true, status: 200, headers: new Map() });
    const tool = { type: "function", name: "run", parameters: { type: "object", properties: {} } };
    await new CodexExecutor().execute({
      model: "gpt-6-sol",
      body: { model: "gpt-6-sol", input: [
        { type: "additional_tools", role: "developer", tools: [tool, { type: "web_search" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "search" }] },
      ], tools: null, tool_choice: "none" },
      stream: true, credentials,
    });
    const [, options] = fetchMock.mock.calls[0];
    const body = JSON.parse(options.body);
    expect(options.headers["x-openai-internal-codex-responses-lite"]).toBeUndefined();
    expect(body.tools).toEqual([tool, { type: "web_search" }]);
    expect(body.input.some(item => item.type === "additional_tools")).toBe(false);
    expect(body.tool_choice).toBe("none");
  });

  it("does not duplicate tools when hosted search appears in both tool locations", async () => {
    const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockResolvedValue({ ok: true, status: 200, headers: new Map() });
    const tool = { type: "function", name: "run", parameters: { type: "object", properties: {} } };
    await new CodexExecutor().execute({
      model: "gpt-6-sol",
      body: { model: "gpt-6-sol", input: [
        { type: "additional_tools", role: "developer", tools: [tool, { type: "web_search" }] },
        { type: "additional_tools", role: "developer", tools: [tool] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "search" }] },
      ], tools: [tool, { type: "web_search" }] },
      stream: true, credentials,
    });
    const [, options] = fetchMock.mock.calls[0];
    const body = JSON.parse(options.body);
    expect(options.headers["x-openai-internal-codex-responses-lite"]).toBeUndefined();
    expect(body.tools).toEqual([tool, { type: "web_search" }]);
    expect(body.input.some(item => item.type === "additional_tools")).toBe(false);
  });
});
