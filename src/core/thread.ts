import { highResolutionCandidates } from "./images";
import {
  escapeMarkdown,
  escapeMarkdownBody,
  formatTweetDate,
  markdownLabels,
} from "./markdown";
import type { Language, MediaItem, Tweet } from "./types";

function compareTweetsOrder(a: Tweet, b: Tweet): number {
  const ta = a.createdAt ?? Infinity;
  const tb = b.createdAt ?? Infinity;
  if (ta !== tb) return ta - tb;
  try {
    const ia = BigInt(a.id);
    const ib = BigInt(b.id);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  } catch {
    return a.id.localeCompare(b.id);
  }
}

export function sameAuthor(a: Tweet, b: Tweet): boolean {
  if (!a.author.id.startsWith("page:") && !b.author.id.startsWith("page:")) {
    return a.author.id === b.author.id;
  }
  return a.author.handle.toLowerCase() === b.author.handle.toLowerCase();
}

function subtreeContains(
  rootId: string,
  targetId: string,
  children: Map<string, Tweet[]>,
): boolean {
  const stack = [rootId];
  const seen = new Set<string>();
  while (stack.length) {
    const id = stack.pop()!;
    if (id === targetId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of children.get(id) ?? []) stack.push(child.id);
  }
  return false;
}

function longestDepth(
  rootId: string,
  children: Map<string, Tweet[]>,
  seen = new Set<string>(),
): number {
  if (seen.has(rootId)) return 0;
  seen.add(rootId);
  let best = 0;
  for (const child of children.get(rootId) ?? []) {
    best = Math.max(best, longestDepth(child.id, children, seen));
  }
  seen.delete(rootId);
  return 1 + best;
}

export function collectAuthorThread(
  anchorId: string,
  tweets: Iterable<Tweet>,
): Tweet[] {
  const byId = new Map<string, Tweet>();
  for (const tweet of tweets) {
    byId.set(tweet.id, tweet);
  }
  const anchor = byId.get(anchorId);
  if (!anchor) return [];

  // Walk upward through consecutive same-author replies to locate the thread root.
  let root = anchor;
  const upVisited = new Set<string>([root.id]);
  while (root.replyTo) {
    const parent = byId.get(root.replyTo);
    if (!parent || upVisited.has(parent.id) || !sameAuthor(parent, anchor)) {
      break;
    }
    upVisited.add(parent.id);
    root = parent;
  }

  // Index only same-author reply edges so bystander replies and side conversations are excluded.
  const children = new Map<string, Tweet[]>();
  for (const tweet of byId.values()) {
    if (
      !tweet.replyTo ||
      tweet.id === tweet.replyTo ||
      !sameAuthor(tweet, root)
    ) {
      continue;
    }
    if (!byId.has(tweet.replyTo)) continue;
    const list = children.get(tweet.replyTo) ?? [];
    list.push(tweet);
    children.set(tweet.replyTo, list);
  }
  for (const list of children.values()) list.sort(compareTweetsOrder);

  const chain: Tweet[] = [root];
  const downVisited = new Set<string>([root.id]);
  let current = root;
  while (true) {
    const nextCandidates = (children.get(current.id) ?? []).filter(
      (child) => !downVisited.has(child.id),
    );
    if (!nextCandidates.length) break;
    let next = nextCandidates[0]!;
    if (nextCandidates.length > 1) {
      next =
        nextCandidates.find((child) =>
          subtreeContains(child.id, anchorId, children),
        ) ??
        [...nextCandidates].sort((a, b) => {
          const depthDiff =
            longestDepth(b.id, children) - longestDepth(a.id, children);
          return depthDiff !== 0 ? depthDiff : compareTweetsOrder(a, b);
        })[0]!;
    }
    downVisited.add(next.id);
    chain.push(next);
    current = next;
  }

  return chain;
}

export function threadToMarkdown(
  tweets: Tweet[],
  language: Language = "en",
): string {
  if (!tweets.length) return "";
  const root = tweets[0]!;
  const baseLabels = markdownLabels[language];
  const threadLabels = {
    en: {
      posts: `${tweets.length} posts`,
      photo: "Photo",
      link: "link",
    },
    zh: {
      posts: `共 ${tweets.length} 条串文`,
      photo: "配图",
      link: "原帖",
    },
    ja: {
      posts: `${tweets.length}件のポスト`,
      photo: "画像",
      link: "リンク",
    },
  }[language];

  const date = formatTweetDate(root.createdAt, language);

  const sections = tweets.map((tweet, index) => {
    const body = escapeMarkdownBody(tweet.text);
    const heading =
      index === 0
        ? `## 1/${tweets.length}`
        : `## ${index + 1}/${tweets.length} ([${threadLabels.link}](${tweet.url}))`;
    const parts = ["---", "", heading, "", body];
    if (!tweet.complete) parts.push("", `> ${baseLabels.incomplete}`);
    for (let i = 0; i < tweet.photos.length; i++) {
      const url =
        highResolutionCandidates(tweet.photos[i]!)[0] ?? tweet.photos[i]!;
      parts.push("", `![${threadLabels.photo} ${index + 1}-${i + 1}](${url})`);
    }
    return parts.join("\n");
  });

  return [
    `# ${escapeMarkdown(root.author.name)} (@${escapeMarkdown(root.author.handle)})`,
    "",
    `${threadLabels.posts} · ${date} · [${baseLabels.viewOriginal}](${root.url})`,
    "",
    ...sections,
    "",
  ].join("\n");
}

export function threadToSavedTweet(
  tweets: Tweet[],
  _language: Language = "en",
): Tweet {
  if (!tweets.length) throw new Error("emptyThread");
  const root = tweets[0]!;
  const total = tweets.length;
  const text = tweets
    .map((tweet, index) => `[${index + 1}/${total}]\n${tweet.text}`)
    .join("\n\n")
    .slice(0, 100_000);

  const photos = [...new Set(tweets.flatMap((tweet) => tweet.photos))].slice(
    0,
    8,
  );

  const seenMedia = new Set<string>();
  const media: MediaItem[] = [];
  for (const tweet of tweets) {
    for (const item of tweet.media ?? []) {
      const key = `${item.kind}|${item.url}|${item.variants[0]?.url ?? ""}|${item.streams?.[0]?.url ?? ""}`;
      if (seenMedia.has(key)) continue;
      seenMedia.add(key);
      media.push(item);
      if (media.length >= 16) break;
    }
    if (media.length >= 16) break;
  }

  return {
    ...root,
    text,
    photos,
    ...(media.length ? { media } : {}),
    complete: tweets.every((tweet) => tweet.complete),
    observedAt: Math.max(...tweets.map((tweet) => tweet.observedAt)),
  };
}
