/**
 * input_type pipeline (upstream a851a89c): embeddingsCore resolves the param from
 * the registry declaration, the OpenAI adapter only emits it when present.
 *
 * ponytail: upstream's tests/unit/embeddingsCore.test.js carries ~750 lines of
 * body/url/header harness — only the input_type block plus the helpers it needs
 * is ported here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the executor layer (transitive imports pull antigravity/kiro chains) and
// tokenRefresh/proxyFetch to keep the import graph side-effect free.
vi.mock("../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({
    refreshCredentials: vi.fn().mockResolvedValue(null),
  })),
  hasSpecializedExecutor: vi.fn(() => false),
}));

vi.mock("../open-sse/services/tokenRefresh.js", () => ({
  refreshWithRetry: vi.fn().mockResolvedValue(null),
}));

vi.mock("../open-sse/utils/proxyFetch.js", () => ({
  default: vi.fn(),
}));

import { handleEmbeddingsCore } from "../open-sse/handlers/embeddingsCore.js";

function makeProviderResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const VALID_EMBEDDING_RESPONSE = {
  object: "list",
  data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
  model: "text-embedding-ada-002",
  usage: { prompt_tokens: 3, total_tokens: 3 },
};

function makeOptions(overrides = {}) {
  return {
    body: { model: "text-embedding-ada-002", input: "Hello world" },
    modelInfo: { provider: "openai", model: "text-embedding-ada-002" },
    credentials: { apiKey: "sk-test-key" },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    onCredentialsRefreshed: vi.fn(),
    onRequestSuccess: vi.fn(),
    ...overrides,
  };
}

describe("handleEmbeddingsCore — input_type", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const nvidiaOptions = (overrides = {}) => makeOptions({
    body: { model: "nvidia/nvidia/nemotron-3.5-embed-8b", input: "Hello world" },
    modelInfo: { provider: "nvidia", model: "nvidia/nemotron-3.5-embed-8b" },
    credentials: { apiKey: "nvapi-test" },
    ...overrides,
  });

  const sentBody = () => JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);

  it("injects the default input_type when the client omits it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeProviderResponse(VALID_EMBEDDING_RESPONSE));

    await handleEmbeddingsCore(nvidiaOptions());

    expect(sentBody().input_type).toBe("query");
  });

  it("keeps a client-supplied input_type", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeProviderResponse(VALID_EMBEDDING_RESPONSE));

    await handleEmbeddingsCore(nvidiaOptions({
      body: { model: "nvidia/nvidia/nemotron-3.5-embed-8b", input: "Hello world", input_type: "passage" },
    }));

    expect(sentBody().input_type).toBe("passage");
  });

  it("replaces an invalid input_type with the default", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeProviderResponse(VALID_EMBEDDING_RESPONSE));

    await handleEmbeddingsCore(nvidiaOptions({
      body: { model: "nvidia/nvidia/nemotron-3.5-embed-8b", input: "Hello world", input_type: "bogus" },
    }));

    expect(sentBody().input_type).toBe("query");
  });

  it("replaces an empty input_type with the default", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeProviderResponse(VALID_EMBEDDING_RESPONSE));

    await handleEmbeddingsCore(nvidiaOptions({
      body: { model: "nvidia/nvidia/nemotron-3.5-embed-8b", input: "Hello world", input_type: "" },
    }));

    expect(sentBody().input_type).toBe("query");
  });

  it("omits input_type for models that do not declare it (nvclip)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeProviderResponse(VALID_EMBEDDING_RESPONSE));

    await handleEmbeddingsCore(nvidiaOptions({
      body: { model: "nvidia/nvidia/nvclip", input: "Hello world" },
      modelInfo: { provider: "nvidia", model: "nvidia/nvclip" },
    }));

    expect("input_type" in sentBody()).toBe(false);
  });

  it("omits input_type for providers whose models declare no params", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeProviderResponse(VALID_EMBEDDING_RESPONSE));

    await handleEmbeddingsCore(makeOptions({
      body: { model: "text-embedding-ada-002", input: "Hello world", input_type: "passage" },
    }));

    expect("input_type" in sentBody()).toBe(false);
  });
});
