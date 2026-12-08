import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "../src/content/model";
import { defaultSettings } from "../src/core/settings";
import { fixtureTweets, NOW } from "./fixtures";

const relayMocks = vi.hoisted(() => {
  (globalThis as any).defineContentScript = (def: unknown) => def;
  return {
    sendMessage: vi.fn(),
    onMessageAdd: vi.fn(),
  };
});

vi.mock("wxt/browser", () => ({
  browser: {
    runtime: {
      id: "ext-id",
      sendMessage: relayMocks.sendMessage,
      onMessage: {
        addListener: relayMocks.onMessageAdd,
      },
    },
  },
}));

import { installNativePage } from "../src/page/native";
import relayScript from "../entrypoints/native-relay.content";

describe("native page fallback, relay limits, and workspace batching", () => {
  const token = "12345678-1234-1234-1234-123456789012";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("falls back to window.name when location.hash is stripped in installNativePage", () => {
    const target = new EventTarget();
    const posted: unknown[] = [];
    const win = Object.assign(target, {
      name: `xtrend-native-${token}`,
      postMessage: (data: unknown) => posted.push(data),
      fetch: vi.fn(),
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("location", {
      origin: "https://x.com",
      pathname: "/i/grok",
      hash: "",
      href: "https://x.com/i/grok",
    });
    vi.stubGlobal("document", {
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { scrollHeight: 0 },
    });
    vi.stubGlobal("XMLHttpRequest", function XHR() {} as any);
    (globalThis.XMLHttpRequest as any).prototype = {
      open() {},
      send() {},
    };

    installNativePage();
    expect(posted).toEqual([{ channel: "xtrend:native:v1", event: "ready" }]);

    const probe = new Event("message");
    Object.assign(probe, {
      source: win,
      origin: "https://x.com",
      data: { channel: "xtrend:native:v1", event: "probe" },
    });
    win.dispatchEvent(probe);
    expect(posted).toHaveLength(2);
  });

  it("returns busy on concurrent native-run and caps probe polling at 160 ticks in native-relay", () => {
    const target = new EventTarget();
    const postMessage = vi.fn();
    const win = Object.assign(target, {
      name: `xtrend-native-${token}`,
      postMessage,
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("location", {
      origin: "https://x.com",
      hash: "",
    });
    const cleanups: (() => void)[] = [];
    const ctx = {
      addEventListener: (
        el: EventTarget,
        type: string,
        fn: EventListenerOrEventListenerObject,
      ) => el.addEventListener(type, fn),
      onInvalidated: (fn: () => void) => cleanups.push(fn),
    };
    (relayScript as unknown as { main: (ctx: unknown) => void }).main(ctx);

    const listener = relayMocks.onMessageAdd.mock.calls[0]![0];
    const firstSend = vi.fn();
    const secondSend = vi.fn();

    expect(
      listener(
        {
          type: "xtrend:native-run",
          token,
          id: "req-1",
          command: { type: "grok", prompt: "hi", temporary: false },
        },
        { id: "ext-id" },
        firstSend,
      ),
    ).toBe(true);

    expect(
      listener(
        {
          type: "xtrend:native-run",
          token,
          id: "req-2",
          command: { type: "grok", prompt: "hi2", temporary: false },
        },
        { id: "ext-id" },
        secondSend,
      ),
    ).toBeUndefined();
    expect(secondSend).toHaveBeenCalledWith({ error: "busy" });

    // Probe polling stops after 160 ticks.
    vi.advanceTimersByTime(160 * 250 + 5000);
    const probes = postMessage.mock.calls.filter(
      ([msg]) => msg?.event === "probe",
    );
    expect(probes).toHaveLength(160);
    cleanups.forEach((fn) => fn());
  });

  it("batches workspace updates, skips empty recalculate, memoizes thread chains, and preserves tweets on anonymous->handle hydration", () => {
    const storage = { async get() {}, async set() {}, async remove() {} };
    const model = new Workspace(
      defaultSettings("en"),
      storage,
      async () => {},
      { jump: () => false, back() {}, fill: () => false },
    );
    try {
      const listener = vi.fn();
      model.subscribe(listener);

      // Empty visible set skips recalculate on 15s timer.
      vi.advanceTimersByTime(15_000);
      expect(listener).not.toHaveBeenCalled();

      const tweets = fixtureTweets(NOW);
      model.batch(() => {
        for (const t of tweets) {
          model.upsert(t, false);
          model.seen(t.id);
        }
      });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(model.snapshot().ranked.length).toBe(tweets.length);

      // Thread memoization returns identical array reference within same dataRevision.
      const firstChain = model.thread(tweets[0]!.id);
      const secondChain = model.thread(tweets[0]!.id);
      expect(firstChain).toBe(secondChain);

      // Initial anonymous -> handle hydration preserves ingested tweets.
      expect(model.account("alice")).toBe(false);
      expect(model.snapshot().account).toBe("alice");
      expect(model.get(tweets[0]!.id)).toBeDefined();

      // Subsequent real account switch resets tweets.
      expect(model.account("bob")).toBe(true);
      expect(model.get(tweets[0]!.id)).toBeUndefined();
    } finally {
      model.destroy();
    }
  });
});
