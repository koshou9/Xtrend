import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAi } from "../src/core/ai";

const mock = vi.hoisted(() => ({
  contains: vi.fn(),
  request: vi.fn(),
  getAll: vi.fn(),
  sendMessage: vi.fn(),
  localGet: vi.fn(),
}));

vi.mock("wxt/browser", () => ({
  browser: {
    permissions: {
      contains: mock.contains,
      request: mock.request,
      getAll: mock.getAll,
    },
    runtime: {
      sendMessage: mock.sendMessage,
    },
    storage: {
      local: {
        get: mock.localGet,
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    tabs: {
      query: vi.fn(),
      sendMessage: vi.fn(),
    },
  },
}));

describe("monitoring and host permission boundaries", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("strips ports via originPattern in permissions.request, permissions.contains, and generateAi while keeping u.origin for AI_KEYS", async () => {
    mock.request.mockResolvedValue(true);
    mock.contains.mockResolvedValue(true);
    mock.localGet.mockResolvedValue({
      "ai-keys:v1": { "https://api.example.com:8443": "sk-port-key" },
    });

    const { originPattern, barkPermission, hubServices } = await import(
      "../src/platform/monitoring"
    );
    const { generateAi } = await import("../src/platform/ai");

    expect(originPattern(new URL("http://localhost:11434/v1"))).toBe(
      "http://localhost/*",
    );
    expect(originPattern(new URL("https://api.example.com:8443/v1"))).toBe(
      "https://api.example.com/*",
    );

    const ai = defaultAi("reply");
    ai.provider = "ollama";
    ai.ollama = { endpoint: "http://localhost:11434/v1", model: "llama3" };
    await expect(hubServices.authorizeAi!(ai)).resolves.toBe(true);
    expect(mock.request).toHaveBeenCalledWith({
      origins: ["http://localhost/*"],
    });

    await expect(
      hubServices.authorizeBark({
        enabled: true,
        server: "http://127.0.0.1:9999",
        deviceKey: "abcdef",
      }),
    ).resolves.toBe(true);
    expect(mock.request).toHaveBeenLastCalledWith({
      origins: ["http://127.0.0.1/*"],
    });

    expect(await barkPermission("http://127.0.0.1:9999/*")).toBe(true);
    expect(mock.contains).toHaveBeenCalledWith({
      origins: ["http://127.0.0.1/*"],
    });

    const fetchStub = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "hi" } }] }),
        ),
    );
    vi.stubGlobal("fetch", fetchStub);
    try {
      ai.provider = "openai";
      ai.openai = {
        endpoint: "https://api.example.com:8443/v1",
        model: "gpt",
      };
      await generateAi(ai, "test prompt");
      expect(mock.contains).toHaveBeenLastCalledWith({
        origins: ["https://api.example.com/*"],
      });
      expect((fetchStub.mock.calls[0] as any)[1].headers.Authorization).toBe(
        "Bearer sk-port-key",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("enforces Firefox 140+ data_collection consent in both authorizeAi and authorizeBark", async () => {
    vi.stubEnv("FIREFOX", "true");
    let resolveGetAll!: (v: unknown) => void;
    mock.getAll.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGetAll = resolve;
        }),
    );

    const { hubServices } = await import("../src/platform/monitoring");
    const ai = defaultAi("reply");
    ai.provider = "openai";
    ai.openai = { endpoint: "https://api.openai.com/v1", model: "gpt" };

    // Pending while getAll is unresolved.
    await expect(hubServices.authorizeAi!(ai)).rejects.toThrow(
      "permissionPending",
    );

    // Firefox < 140 returns permissions without data_collection array.
    resolveGetAll({});
    await new Promise((r) => setTimeout(r, 0));
    await expect(hubServices.authorizeAi!(ai)).rejects.toThrow(
      "firefoxUpgrade",
    );
    expect(mock.request).not.toHaveBeenCalled();

    // Grok requires no external host permission even on Firefox < 140.
    await expect(
      hubServices.authorizeAi!({ ...ai, provider: "grok" }),
    ).resolves.toBe(true);

    // Firefox 140+ includes data_collection.
    vi.resetModules();
    mock.getAll.mockResolvedValue({ data_collection: [] });
    mock.request.mockResolvedValue(true);
    const mod140 = await import("../src/platform/monitoring");
    await new Promise((r) => setTimeout(r, 0));
    await expect(mod140.hubServices.authorizeAi!(ai)).resolves.toBe(true);
    expect(mock.request).toHaveBeenCalledWith({
      origins: ["https://api.openai.com/*"],
      data_collection: ["websiteContent"],
    });
  });

  it("reuses shared sendMessage error semantics for monitoring operations", async () => {
    mock.sendMessage.mockResolvedValueOnce({ ok: false });
    const { hubServices } = await import("../src/platform/monitoring");
    await expect(hubServices.events()).rejects.toThrow("operationFailed");
  });
});
