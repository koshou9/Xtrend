import { describe, expect, it } from "vitest";
import { cleanTweet } from "../src/core/wire";
import { cleanSavedPost } from "../src/core/research";
import {
  collectAuthorThread,
  sameAuthor,
  threadToMarkdown,
  threadToSavedTweet,
} from "../src/core/thread";
import type { Tweet } from "../src/core/types";

function makeTweet(id: string, overrides: Partial<Tweet> = {}): Tweet {
  return {
    id,
    author: {
      id: "1001",
      name: "Alice Example",
      handle: "alice",
    },
    text: `Post ${id}`,
    createdAt: 1_700_000_000_000 + Number(id),
    url: `https://x.com/alice/status/${id}`,
    counts: {
      views: 1000,
      likes: 10,
      reposts: 2,
      replies: 1,
      bookmarks: 3,
    },
    photos: [],
    observedAt: 1_700_000_005_000,
    complete: true,
    source: "graphql",
    replyTo: null,
    conversationId: "1",
    ...overrides,
  };
}

describe("thread collection, markdown export, and saved merge", () => {
  it("assembles ordered same-author main chain from root, middle, or tail and excludes bystander replies", () => {
    const t1 = makeTweet("1", { replyTo: null, text: "Root post" });
    const t2 = makeTweet("2", { replyTo: "1", text: "Second post" });
    const bystander = makeTweet("20", {
      replyTo: "1",
      author: { id: "2002", name: "Bob", handle: "bob" },
      text: "Bystander reply",
    });
    const authorToBystander = makeTweet("21", {
      replyTo: "20",
      text: "Author replying to Bob",
    });
    const t3Dom = makeTweet("3", {
      replyTo: "2",
      author: { id: "page:Alice", name: "Alice Example", handle: "Alice" },
      source: "page",
      text: "Third post from DOM",
    });

    const pool = [t3Dom, bystander, authorToBystander, t1, t2];
    expect(collectAuthorThread("1", pool).map((t) => t.id)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(collectAuthorThread("2", pool).map((t) => t.id)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(collectAuthorThread("3", pool).map((t) => t.id)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(collectAuthorThread("20", pool).map((t) => t.id)).toEqual(["20"]);
    expect(collectAuthorThread("21", pool).map((t) => t.id)).toEqual(["21"]);
    expect(sameAuthor(t1, t3Dom)).toBe(true);
    expect(sameAuthor(t1, bystander)).toBe(false);
  });

  it("handles branched self-replies by preferring anchor branch and defends against cycles", () => {
    const t1 = makeTweet("1", { replyTo: null });
    const branchA = makeTweet("2", { replyTo: "1", createdAt: 100 });
    const branchB = makeTweet("3", { replyTo: "1", createdAt: 200 });
    const branchBChild = makeTweet("4", { replyTo: "3", createdAt: 300 });

    expect(
      collectAuthorThread("2", [t1, branchA, branchB, branchBChild]).map(
        (t) => t.id,
      ),
    ).toEqual(["1", "2"]);
    expect(
      collectAuthorThread("1", [t1, branchA, branchB, branchBChild]).map(
        (t) => t.id,
      ),
    ).toEqual(["1", "3", "4"]);

    const cyc1 = makeTweet("10", { replyTo: "11" });
    const cyc2 = makeTweet("11", { replyTo: "10" });
    const cycResult = collectAuthorThread("10", [cyc1, cyc2]).map((t) => t.id);
    expect(cycResult).toHaveLength(2);
    expect(new Set(cycResult)).toEqual(new Set(["10", "11"]));
  });

  it("renders readable markdown with high-res photo URLs and incomplete markers", () => {
    const t1 = makeTweet("1", {
      text: "1. Intro *point*",
      photos: ["https://pbs.twimg.com/media/abc.jpg"],
    });
    const t2 = makeTweet("2", {
      replyTo: "1",
      text: "# Second item",
      complete: false,
    });
    const md = threadToMarkdown([t1, t2], "zh");
    expect(md).toContain("# Alice Example (@alice)");
    expect(md).toContain("共 2 条串文");
    expect(md).toContain("1\\. Intro \\*point\\*");
    expect(md).toContain("\\# Second item");
    expect(md).toContain("正文不完整");
    expect(md).toContain(
      "https://pbs.twimg.com/media/abc?format=jpg&name=4096x4096",
    );
  });

  it("merges thread into a single cleanSavedPost-compatible Tweet within limits", () => {
    const t1 = makeTweet("1", {
      text: "A".repeat(60_000),
      photos: Array.from(
        { length: 5 },
        (_, i) => `https://pbs.twimg.com/media/p${i}.jpg`,
      ),
      media: Array.from({ length: 10 }, (_, i) => ({
        kind: "photo" as const,
        url: `https://pbs.twimg.com/media/p${i}.jpg`,
        variants: [],
      })),
    });
    const t2 = makeTweet("2", {
      replyTo: "1",
      text: "B".repeat(60_000),
      photos: Array.from(
        { length: 6 },
        (_, i) => `https://pbs.twimg.com/media/q${i}.jpg`,
      ),
      media: Array.from({ length: 10 }, (_, i) => ({
        kind: "photo" as const,
        url: `https://pbs.twimg.com/media/q${i}.jpg`,
        variants: [],
      })),
      complete: false,
    });
    const merged = threadToSavedTweet([t1, t2], "en");
    expect(merged.id).toBe("1");
    expect(merged.text.length).toBeLessThanOrEqual(100_000);
    expect(merged.photos).toHaveLength(8);
    expect(merged.media).toHaveLength(16);
    expect(merged.complete).toBe(false);
    expect(cleanTweet(merged)).not.toBeNull();
    expect(
      cleanSavedPost({
        tweet: merged,
        tags: ["thread"],
        note: "Saved note",
        savedAt: Date.now(),
      }),
    ).not.toBeNull();
  });

  it("handles out-of-range createdAt timestamps in threadToMarkdown without throwing", () => {
    const t1 = makeTweet("1", { createdAt: 9e15 });
    const md = threadToMarkdown([t1], "en");
    expect(md).toContain("Date unavailable");
  });
});
