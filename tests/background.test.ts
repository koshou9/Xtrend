import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StoragePort } from "../src/core/cache";
import { defaultSettings } from "../src/core/settings";
import { NOW } from "./fixtures";

const mocks = vi.hoisted(() => {
  (globalThis as any).defineBackground = (fn: () => void) => fn;
  return {
    alarmsGet: vi.fn(),
    alarmsCreate: vi.fn(),
    onAlarm: vi.fn(),
    onInstalled: vi.fn(),
    onStartup: vi.fn(),
    onRemoved: vi.fn(),
    onMessage: vi.fn(),
    localData: {} as Record<string, any>,
    sessionData: {} as Record<string, any>,
  };
});

vi.mock("wxt/browser", () => ({
  browser: {
    runtime: {
      id: "ext-id",
      getURL: (p: string) => `chrome-extension://ext-id${p}`,
      getManifest: () => ({ version: "0.3.6" }),
      onInstalled: { addListener: mocks.onInstalled },
      onStartup: { addListener: mocks.onStartup },
      onMessage: { addListener: mocks.onMessage },
    },
    alarms: {
      get: mocks.alarmsGet,
      create: mocks.alarmsCreate,
      onAlarm: { addListener: mocks.onAlarm },
    },
    tabs: {
      onRemoved: { addListener: mocks.onRemoved },
    },
    storage: {
      local: {
        get: async (k: string | null) =>
          k === null
            ? structuredClone(mocks.localData)
            : { [k]: structuredClone(mocks.localData[k]) },
        set: async (v: Record<string, unknown>) => {
          Object.assign(mocks.localData, structuredClone(v));
        },
        remove: async (k: string) => {
          delete mocks.localData[k];
        },
      },
      session: {
        get: async (k: string) => ({
          [k]: structuredClone(mocks.sessionData[k]),
        }),
        set: async (v: Record<string, unknown>) => {
          Object.assign(mocks.sessionData, structuredClone(v));
        },
      },
    },
    permissions: {
      contains: vi.fn(async () => true),
      getAll: vi.fn(async () => ({ data_collection: ["websiteContent"] })),
    },
  },
}));

import backgroundInit, {
  createBackgroundHandler,
} from "../entrypoints/background";

function memoryStorage(): StoragePort {
  const map = new Map<string, unknown>();
  return {
    async get(key) {
      return structuredClone(map.get(key));
    },
    async set(key, value) {
      map.set(key, structuredClone(value));
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

describe("background handler privilege & lifecycle boundaries", () => {
  const extSender = {
    id: "ext-id",
    url: "chrome-extension://ext-id/popup.html",
  };
  const pageSender = {
    id: "ext-id",
    url: "https://x.com/home",
    frameId: 0,
    tab: { id: 7 },
  };

  beforeEach(() => {
    mocks.localData = {};
    mocks.sessionData = {};
    vi.clearAllMocks();
  });

  it("enforces sender trust boundaries between extension pages, content pages, subframes, and untrusted origins", async () => {
    const storage = memoryStorage();
    const runAi = vi.fn(async () => ({ text: "ok" }));
    const cleanupNative = vi.fn(async () => {});
    const handler = createBackgroundHandler({
      storage,
      loadSettings: async () => defaultSettings("en"),
      runtimeId: () => "ext-id",
      extensionOrigin: () => "chrome-extension://ext-id/",
      manifestVersion: () => "0.3.6",
      checkPermission: async () => true,
      runAi,
      cleanupNative,
    });

    // Wrong extension id or untrusted URL is rejected.
    expect(
      await handler.handleMessage(
        { type: "xtrend:monitor-list" },
        { id: "other", url: "chrome-extension://ext-id/popup.html" },
      ),
    ).toEqual({ ok: false, error: "operationFailed" });
    expect(
      await handler.handleMessage(
        { type: "xtrend:health-report", health: {} },
        { id: "ext-id", url: "https://evil.test/", frameId: 0, tab: { id: 1 } },
      ),
    ).toEqual({ ok: false, error: "operationFailed" });
    expect(
      await handler.handleMessage(
        { type: "xtrend:health-report", health: {} },
        { ...pageSender, frameId: 1 },
      ),
    ).toEqual({ ok: false, error: "operationFailed" });

    // Extension popup cannot invoke page-only handlers.
    expect(
      await handler.handleMessage(
        {
          type: "xtrend:monitor-hit",
          hit: {
            id: "1",
            account: "a",
            author: { name: "A", handle: "a" },
            url: "https://x.com/a/status/1",
            views: 100,
            velocity: 10,
            reasons: ["keyword:k"],
            at: Date.now(),
          },
        },
        extSender,
      ),
    ).toEqual({ ok: false, error: "operationFailed" });
    expect(
      await handler.handleMessage(
        { type: "xtrend:health-report", health: { posts: 5 } },
        extSender,
      ),
    ).toEqual({ ok: false, error: "operationFailed" });

    // Content script page cannot invoke extension-only handlers or update ai settings.
    for (const msg of [
      { type: "xtrend:diagnostics" },
      { type: "xtrend:monitor-list" },
      { type: "xtrend:bark-test" },
      { type: "xtrend:bark-config", bark: { enabled: false } },
      { type: "xtrend:ai-config", ai: defaultSettings("en").ai },
      {
        type: "xtrend:settings-update",
        patch: { ai: defaultSettings("en").ai },
      },
    ]) {
      expect(await handler.handleMessage(msg, pageSender)).toEqual({
        ok: false,
        error: "operationFailed",
      });
    }

    // Valid extension diagnostics request succeeds.
    const diag = await handler.handleMessage(
      { type: "xtrend:diagnostics" },
      extSender,
    );
    expect(diag.ok).toBe(true);
  });

  it("persists page diagnostics in storage.session, cleans on tab removal, and falls back when session storage is absent", async () => {
    const sessionMap: Record<string, any> = {};
    const handler = createBackgroundHandler({
      storage: memoryStorage(),
      loadSettings: async () => defaultSettings("en"),
      session: {
        get: async (k: string | string[] | Record<string, any> | null) => {
          const key = typeof k === "string" ? k : "xtrend-pages:v1";
          return { [key]: structuredClone(sessionMap[key]) };
        },
        set: async (v: Record<string, unknown>) => {
          Object.assign(sessionMap, structuredClone(v));
        },
      },
      local: {
        get: async () => ({}),
        set: async () => {},
      },
      runtimeId: () => "ext-id",
      extensionOrigin: () => "chrome-extension://ext-id/",
      manifestVersion: () => "0.3.6",
      checkPermission: async () => true,
      cleanupNative: async () => {},
    });

    await handler.handleMessage(
      {
        type: "xtrend:health-report",
        health: {
          posts: 12,
          lastRead: NOW,
          capabilities: {
            reposts: true,
            quotes: false,
            grok: true,
            temporary: true,
          },
          error: "",
        },
      },
      pageSender,
    );
    expect(Object.keys(sessionMap)).toContain("xtrend-pages:v1");
    const firstDiag = (await handler.handleMessage(
      { type: "xtrend:diagnostics" },
      extSender,
    )) as { ok: true; value: { pages: any[] } };
    expect(firstDiag.value.pages).toHaveLength(1);
    expect(firstDiag.value.pages[0].posts).toBe(12);

    await handler.onTabRemoved(7);
    const afterRemove = (await handler.handleMessage(
      { type: "xtrend:diagnostics" },
      extSender,
    )) as { ok: true; value: { pages: any[] } };
    expect(afterRemove.value.pages).toEqual([]);

    // Fallback when browser.storage.session is undefined.
    const noSessionHandler = createBackgroundHandler({
      storage: memoryStorage(),
      loadSettings: async () => defaultSettings("en"),
      session: undefined,
      local: { get: async () => ({}), set: async () => {} },
      runtimeId: () => "ext-id",
      extensionOrigin: () => "chrome-extension://ext-id/",
      manifestVersion: () => "0.3.6",
      checkPermission: async () => true,
      cleanupNative: async () => {},
    });
    await noSessionHandler.handleMessage(
      { type: "xtrend:health-report", health: { posts: 3 } },
      pageSender,
    );
    const fallbackDiag = (await noSessionHandler.handleMessage(
      { type: "xtrend:diagnostics" },
      extSender,
    )) as { ok: true; value: { pages: any[] } };
    expect(fallbackDiag.value.pages).toHaveLength(1);
    expect(fallbackDiag.value.pages[0].posts).toBe(3);
  });

  it("checks alarms.get before alarms.create and runs maintenance only on alarm/install/startup", async () => {
    mocks.alarmsGet.mockResolvedValueOnce({ name: "xtrend-local-maintenance" });
    (backgroundInit as unknown as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.alarmsGet).toHaveBeenCalledWith("xtrend-local-maintenance");
    expect(mocks.alarmsCreate).not.toHaveBeenCalled();

    mocks.alarmsGet.mockResolvedValueOnce(undefined);
    (backgroundInit as unknown as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.alarmsCreate).toHaveBeenCalledWith(
      "xtrend-local-maintenance",
      { periodInMinutes: 1 },
    );
    expect(mocks.onInstalled).toHaveBeenCalled();
    expect(mocks.onStartup).toHaveBeenCalled();
    expect(mocks.onAlarm).toHaveBeenCalled();
  });
});
