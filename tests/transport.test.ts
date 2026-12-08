import { afterEach, describe, expect, it, vi } from "vitest";
import { extractGraph } from "../src/core/normalize";
import { rawTweet } from "./fixtures";
import {
  allowedURL,
  filteredHeaders,
  installObserver,
  readGrokResponse,
} from "../src/page/observer";
describe("restricted page transport", () => {
  it("recognizes current quote result links without including unrelated tweets", () => {
    const original = rawTweet("100");
    const quote = {
      ...rawTweet("200"),
      quoted_status_result: { result: original },
    };
    expect(
      extractGraph(
        { entries: [quote, rawTweet("300")] },
        "100",
        "quote",
      ).relations.map((r) => r.kind === "quote" && r.tweet.id),
    ).toEqual(["200"]);
    expect(
      extractGraph({ entries: [quote] }, "999", "quote").relations,
    ).toEqual([]);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("allows only same-origin read-only X GraphQL routes and excludes Grok routes", () => {
    expect(
      allowedURL("/i/api/graphql/observed/Retweeters", "https://x.com"),
    ).toBe(true);
    expect(allowedURL("/i/api/graphql/hash/QuoteTweets", "https://x.com")).toBe(
      true,
    );
    expect(
      allowedURL("/i/api/graphql/hash/SearchTimeline", "https://x.com"),
    ).toBe(true);
    for (const url of [
      "https://api.x.ai/chat",
      "https://tracker.test/i/api/graphql/a/b",
      "https://pro.x.com/i/api/graphql/a/b",
      "/logout",
      "/i/api/1.1/account/settings.json",
      "/i/api/graphql/hash/DmInbox",
      "/i/api/graphql/hash/CreateTweet",
      "/i/api/graphql/hash/CreateGrokConversation",
      "/i/api/graphql/hash/CreateGrokConversationResponse",
      "/i/api/graphql/hash/GrokAddResponse",
      "/i/api/2/grok/add_response.json",
      "/i/api/2/grok/conversation_history.json",
    ])
      expect(allowedURL(url, "https://x.com")).toBe(false);
  });
  it("captures only x-csrf-token in filteredHeaders and never copies authorization", () => {
    const headers = new Headers({
      authorization: "Bearer secret-token",
      "content-type": "application/json",
      "x-csrf-token": "csrf-123",
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-active-user": "yes",
    });
    expect(filteredHeaders(headers)).toEqual({ "x-csrf-token": "csrf-123" });
    expect(
      filteredHeaders(new Headers({ authorization: "Bearer secret" })),
    ).toEqual({});
  });
  it("handles capabilities and reset synchronously and ignores cancel commands", async () => {
    const target = new EventTarget();
    const posted: unknown[] = [];
    const fetchMock = vi.fn(
      async () =>
        new Response('{"token":"secret"}', {
          headers: { "content-type": "application/json" },
        }),
    );
    const win = Object.assign(target, {
      postMessage: (data: unknown) => posted.push(data),
      fetch: fetchMock as typeof fetch,
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("location", {
      origin: "https://x.com",
      href: "https://x.com/home",
    });
    vi.stubGlobal("XMLHttpRequest", function XHR() {} as any);
    (globalThis.XMLHttpRequest as any).prototype = {
      open() {},
      send() {},
      setRequestHeader() {},
    };
    installObserver();
    await win.fetch("https://x.com/i/api/2/grok/add_response.json", {
      method: "POST",
      headers: { authorization: "Bearer secret", "x-csrf-token": "csrf" },
      body: JSON.stringify({ message: "private" }),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(posted).toEqual([]);
    const dispatchCmd = (id: string, command: unknown) => {
      const ev = new Event("message");
      Object.assign(ev, {
        source: win,
        origin: "https://x.com",
        data: { channel: "xtrend:v1", event: "command", id, command },
      });
      win.dispatchEvent(ev);
    };
    dispatchCmd("c1", { type: "cancel", target: "c0" });
    expect(posted).toEqual([]);
    dispatchCmd("c2", { type: "capabilities" });
    expect(posted.some((m: any) => m.event === "reply" && m.id === "c2")).toBe(
      true,
    );
  });
  it("assembles UTF-8 tokens split across stream chunks", async () => {
    const bytes = new TextEncoder().encode(
      'data: {"result":{"response":{"token":"你"}}}\n\ndata: {"result":{"response":{"token":"好"}}}\n\ndata: [DONE]\n',
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7)
          controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    });
    expect(await readGrokResponse(new Response(stream))).toBe("你好");
  });
  it("does not present arbitrary server errors as generated drafts", async () => {
    await expect(
      readGrokResponse(new Response('{"error":"access denied"}')),
    ).rejects.toThrow("unrecognizedResponse");
  });
  it("respects cancellation", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      readGrokResponse(new Response("hello"), abort.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  it("handles modelResponse format from alternative Grok responses", async () => {
    const bytes = new TextEncoder().encode(
      'data: {"modelResponse":{"message":"Generated draft reply"}}\n\ndata: [DONE]\n',
    );
    expect(await readGrokResponse(new Response(bytes))).toBe(
      "Generated draft reply",
    );
  });
});
