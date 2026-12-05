// A bare RESOURCE_EXHAUSTED from Antigravity (generic message, no details) is a refusal of the
// request body, not a quota signal: it repeats for the same body every time, while real quota
// errors carry reset info. It must not be retried, refresh quota, or lock the account's model.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { AntigravityExecutor, isAntigravityPromptRejection, moveSystemInstructionToContents, ANTIGRAVITY_PROMPT_REJECTED_MESSAGE } = await import("../open-sse/executors/antigravity.js");
const { parseUpstreamError } = await import("../open-sse/utils/error.js");

// Exact upstream body from the failing request log.
const BARE = JSON.stringify({ error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } });
const WITH_RETRY_INFO = JSON.stringify({ error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED",
  details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3s" }] } });
const REAL_QUOTA = JSON.stringify({ error: { code: 429, message: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h56m48s.", status: "RESOURCE_EXHAUSTED",
  details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetTimeStamp: new Date(Date.now() + 3600_000).toISOString() } }] } });

const response = (status, body) => new Response(body, { status, headers: { "content-type": "application/json" } });

// proxyAwareFetch's DNS-bypass path returns this shape: no clone(), and text() drains the
// socket, so a second read gets nothing.
const bypassResponse = (status, body) => {
  let drained = false;
  const res = {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    headers: new Map([["content-type", "application/json"]]),
    text: async () => { if (drained) return ""; drained = true; return body; },
  };
  res.json = async () => JSON.parse(await res.text());
  return res;
};

// Mayday's antigravity registry lists two baseUrls, so base.execute would rotate to the
// second host on every 429 and the call counts below would measure URL rotation instead of
// the retry semantics under test. Pin the fallback count to one; rotation is registry
// config, orthogonal to this logic.
const makeExecutor = () => {
  const ag = new AntigravityExecutor();
  ag.getFallbackCount = () => 1;
  return ag;
};

beforeEach(() => fetchMock.mockReset());

describe("isAntigravityPromptRejection", () => {
  it("matches the bare RESOURCE_EXHAUSTED body", () => {
    expect(isAntigravityPromptRejection(429, BARE)).toBe(true);
  });

  it.each([
    ["one with RetryInfo details", 429, WITH_RETRY_INFO],
    ["a real quota error", 429, REAL_QUOTA],
    ["a non-429 status", 503, BARE],
    ["an empty body", 429, ""],
    ["a non-JSON body", 429, "Resource has been exhausted (e.g. check quota)."],
  ])("does not match %s", (_label, status, body) => {
    expect(isAntigravityPromptRejection(status, body)).toBe(false);
  });
});

describe("Antigravity executor handling", () => {
  const ag = makeExecutor();

  it("does not retry the bare rejection", async () => {
    expect(await ag.computeRetryDelay(response(429, BARE), 1)).toBe(false);
  });

  it("still backs off on other 429s", async () => {
    expect(await ag.computeRetryDelay(response(429, ""), 1)).toBe(2000);
  });

  it("reports it as a request-scoped 400 with an explanation", async () => {
    const parsed = await parseUpstreamError(response(429, BARE), ag);
    // chat.js gates handleAntigravityQuotaError + the 429 quota burn on
    // result.status === 409 || 429, so a mapped 400 can never reach that path.
    expect(parsed).toMatchObject({ statusCode: 400, message: ANTIGRAVITY_PROMPT_REJECTED_MESSAGE });
  });

  it("keeps real quota errors account-scoped at 429", async () => {
    const parsed = await parseUpstreamError(response(429, REAL_QUOTA), ag);
    expect(parsed.statusCode).toBe(429);
    expect(parsed.message).toContain("Individual quota reached");
  });

  it("makes exactly one upstream call for a rejected request", async () => {
    fetchMock.mockImplementation(async () => response(429, BARE));
    const { response: upstream } = await ag.execute({
      model: "gemini-3.8-flash-high",
      body: { model: "gemini-3.8-flash-high", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: {} } },
      stream: true,
      credentials: { accessToken: "t", projectId: "p", connectionId: "c" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await parseUpstreamError(upstream, ag)).statusCode).toBe(400);
  });

  it("does not retry the bare rejection on the DNS-bypass response shape", async () => {
    fetchMock.mockImplementation(async () => bypassResponse(429, BARE));
    const { response: upstream } = await ag.execute({
      model: "gemini-3.8-flash-high",
      body: { model: "gemini-3.8-flash-high", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: {} } },
      stream: true,
      credentials: { accessToken: "t", projectId: "p", connectionId: "c" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The retry hook already read the body; the error parser must still see it.
    expect(await parseUpstreamError(upstream, ag)).toMatchObject({ statusCode: 400, message: ANTIGRAVITY_PROMPT_REJECTED_MESSAGE });
  });
});

// Google keeps adding fingerprints, so ANTIGRAVITY_PROMPT_REWRITES always trails it. Antigravity
// only checks systemInstruction (the same text in a user turn passes, probed live), so a refused
// prompt is retried once with its system text moved into the first user turn.
describe("retry with the system prompt in the first user turn", () => {
  const ag = makeExecutor();
  const SYSTEM = "Follow the house rules.";
  const sentBody = (call) => JSON.parse(fetchMock.mock.calls[call][1].body);
  const run = (generationConfig = {}) => ag.execute({
    model: "gemini-3.8-flash-high",
    body: {
      model: "gemini-3.8-flash-high",
      request: {
        systemInstruction: { role: "user", parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig,
      },
    },
    stream: false,
    credentials: { accessToken: "t", projectId: "p", connectionId: "c" },
  });
  const ok = (extra = {}) => response(200, JSON.stringify({ response: {
    candidates: [{ content: { role: "model", parts: [{ text: "pong" }] }, finishReason: "STOP", ...extra }],
  } }));

  it("moves the system text to the front of the first user turn and succeeds", async () => {
    fetchMock.mockResolvedValueOnce(response(429, BARE)).mockResolvedValueOnce(ok());
    const { response: upstream } = await run();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentBody(0).request.systemInstruction.parts).toContainEqual({ text: SYSTEM });
    expect((sentBody(1).request.systemInstruction?.parts || []).map((p) => p.text)).not.toContain(SYSTEM);
    expect(sentBody(1).request.contents).toEqual([{ role: "user", parts: [{ text: SYSTEM }, { text: "hi" }] }]);
    expect(upstream.status).toBe(200);
  });

  it.each([
    ["Response", response],
    ["DNS-bypass response", bypassResponse],
  ])("reports the request-scoped 400 when the moved prompt is refused too (%s)", async (_label, make) => {
    fetchMock.mockImplementation(async () => make(429, BARE));
    const { response: upstream } = await run();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await parseUpstreamError(upstream, ag)).toMatchObject({ statusCode: 400, message: ANTIGRAVITY_PROMPT_REJECTED_MESSAGE });
  });

  it("moves the prompt after a rejection on the DNS-bypass response shape", async () => {
    fetchMock.mockResolvedValueOnce(bypassResponse(429, BARE)).mockResolvedValueOnce(ok());
    const { response: upstream } = await run();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((sentBody(1).request.systemInstruction?.parts || []).map((p) => p.text)).not.toContain(SYSTEM);
    expect(upstream.status).toBe(200);
  });

  it("does not move the prompt for a real quota error", async () => {
    fetchMock.mockImplementation(async () => new Response(REAL_QUOTA, { status: 429, headers: { "content-type": "application/json", "retry-after": "3600" } }));
    const { response: upstream } = await run();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(upstream.status).toBe(429);
  });

  it("does not move the prompt for image generation (it never sends systemInstruction)", async () => {
    fetchMock.mockImplementation(async () => response(429, BARE));
    const { response: upstream } = await ag.execute({
      model: "gemini-3.1-flash-image",
      body: { model: "gemini-3.1-flash-image", request: { systemInstruction: { role: "user", parts: [{ text: SYSTEM }] }, contents: [{ role: "user", parts: [{ text: "a cat" }] }] } },
      stream: false,
      credentials: { accessToken: "t", projectId: "p", connectionId: "c" },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await parseUpstreamError(upstream, ag)).statusCode).toBe(400);
  });
});

describe("moveSystemInstructionToContents", () => {
  it("returns null when there is no system text to move", () => {
    const contents = [{ role: "user", parts: [{ text: "hi" }] }];
    expect(moveSystemInstructionToContents({ request: { contents } })).toBeNull();
    expect(moveSystemInstructionToContents({ request: { contents, systemInstruction: { role: "user", parts: [{ text: "  " }] } } })).toBeNull();
  });

  it("does not mutate the original envelope", () => {
    const body = { request: { systemInstruction: { role: "user", parts: [{ text: "rules" }] }, contents: [{ role: "user", parts: [{ text: "hi" }] }] } };
    const moved = moveSystemInstructionToContents(body);
    expect(body.request.systemInstruction.parts).toEqual([{ text: "rules" }]);
    expect(body.request.contents).toHaveLength(1);
    expect(moved.request.contents[0]).toEqual({ role: "user", parts: [{ text: "rules" }, { text: "hi" }] });
  });
});

describe("official AG identity injection", () => {
  const ag = makeExecutor();
  const creds = { accessToken: "t", projectId: "p", connectionId: "c" };
  const req = (systemInstruction) => ({
    request: {
      ...(systemInstruction && { systemInstruction }),
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: {},
    },
  });

  it("prepends ANTIGRAVITY_DEFAULT_SYSTEM when the system prompt lacks the identity", () => {
    const out = ag.transformRequest("gemini-3.8-flash-high", req(), false, creds);
    expect(out.request.systemInstruction.parts[0].text).toContain("You are Antigravity");
  });

  it("does not double-inject when the identity is already present", () => {
    const out = ag.transformRequest(
      "gemini-3.8-flash-high",
      req({ role: "user", parts: [{ text: "You are Antigravity Agent, per the docs." }] }),
      false,
      creds
    );
    expect(out.request.systemInstruction.parts).toHaveLength(1);
  });
});
