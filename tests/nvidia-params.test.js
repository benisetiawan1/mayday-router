import { describe, it, expect } from "vitest";
import nvidiaConfig from "../open-sse/providers/registry/nvidia.js";

// ponytail: upstream's tests/unit/nvidia-params.test.js also covers transport quirks,
// capabilities and executor fallbacks that differ in Mayday — only the embedding-model
// assertions from a851a89c are ported here.

describe("NVIDIA embedding registry", () => {
  it("drops the deleted nv-embedqa-e5-v5 model", () => {
    const ids = nvidiaConfig.models.map((m) => m.id);
    expect(ids).not.toContain("nvidia/nv-embedqa-e5-v5");
  });

  it("lists the live embedding models", () => {
    const ids = nvidiaConfig.models.map((m) => m.id);
    const expected = [
      "nvidia/nemotron-3.5-embed-8b",
      "nvidia/nemotron-3.5-embed-1b",
      "nvidia/nemotron-3-embed-1b",
      "nvidia/nv-embedqa-mistral-7b-v2",
      "nvidia/embed-qa-4",
      "nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1",
      "nvidia/llama-3.2-nv-embedqa-1b-v1",
      "nvidia/nvclip",
    ];
    for (const id of expected) expect(ids).toContain(id);
    for (const id of expected) {
      const m = nvidiaConfig.models.find((x) => x.id === id);
      expect(m.kind).toBe("embedding");
    }
  });

  it("asymmetric embedding models declare input_type, nvclip does not", () => {
    const asymmetric = [
      "nvidia/nemotron-3.5-embed-8b",
      "nvidia/nemotron-3.5-embed-1b",
      "nvidia/nemotron-3-embed-1b",
      "nvidia/nv-embedqa-mistral-7b-v2",
      "nvidia/embed-qa-4",
      "nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1",
      "nvidia/llama-3.2-nv-embedqa-1b-v1",
    ];
    for (const id of asymmetric) {
      const m = nvidiaConfig.models.find((x) => x.id === id);
      expect(m.params).toEqual(["input_type"]);
    }
    const nvclip = nvidiaConfig.models.find((x) => x.id === "nvidia/nvclip");
    expect(nvclip.params).toBeUndefined();
  });
});
