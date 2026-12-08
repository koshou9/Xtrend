import type {
  Author,
  Capabilities,
  GraphPage,
  MediaItem,
  MediaVariant,
  PageSnapshot,
  Reply,
  StreamSource,
  Tweet,
  Relation,
} from "./types";
import {
  mediaImageURL,
  profileImageURL,
  streamMediaURL,
  variantLabel,
  videoMediaURL,
} from "./images";
type Obj = Record<string, any>;
const object = (v: unknown): v is Obj =>
  !!v && typeof v === "object" && !Array.isArray(v);
const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;
const validTimestamp = (v: unknown): v is number =>
  finite(v) && Number.isFinite(new Date(v).getTime());
function author(v: unknown): Author | null {
  if (
    !object(v) ||
    !/^[A-Za-z0-9_]{1,50}$/.test(v.handle) ||
    typeof v.name !== "string" ||
    typeof v.id !== "string"
  )
    return null;
  const avatar = profileImageURL(v.avatar);
  return {
    id: v.id.slice(0, 80),
    name: v.name.slice(0, 200),
    handle: v.handle,
    ...(avatar ? { avatar } : {}),
  };
}
export function cleanTweet(v: unknown): Tweet | null {
  if (
    !object(v) ||
    typeof v.id !== "string" ||
    !/^\d{1,30}$/.test(v.id) ||
    !object(v.counts) ||
    !validTimestamp(v.observedAt)
  )
    return null;
  const a = author(v.author);
  if (!a || typeof v.text !== "string") return null;
  const counts = Object.fromEntries(
    ["views", "likes", "reposts", "replies", "bookmarks"].map((k) => [
      k,
      finite(v.counts[k]) && Number.isSafeInteger(v.counts[k])
        ? v.counts[k]
        : null,
    ]),
  ) as Tweet["counts"];
  const photos = Array.isArray(v.photos)
    ? v.photos.slice(0, 8).filter((p): p is string => {
        if (typeof p !== "string" || p.length > 2000) return false;
        try {
          const u = new URL(p);
          return (
            u.protocol === "https:" &&
            u.hostname === "pbs.twimg.com" &&
            u.pathname.startsWith("/media/")
          );
        } catch {
          return false;
        }
      })
    : [];
  const media: MediaItem[] = Array.isArray(v.media)
    ? v.media.slice(0, 16).flatMap((item): MediaItem[] => {
        if (!object(item) || !["photo", "gif", "video"].includes(item.kind))
          return [];
        if (item.kind === "photo") {
          const url = mediaImageURL(item.url);
          return url ? [{ kind: "photo", url, variants: [] }] : [];
        }
        const url = mediaImageURL(item.url) ?? "";
        const variants: MediaVariant[] = Array.isArray(item.variants)
          ? item.variants.slice(0, 16).flatMap((variant): MediaVariant[] => {
              if (!object(variant)) return [];
              const variantUrl = videoMediaURL(variant.url);
              if (!variantUrl) return [];
              const bitrate = finite(variant.bitrate)
                ? variant.bitrate
                : undefined;
              const label =
                typeof variant.label === "string" && variant.label.trim()
                  ? variant.label.trim().slice(0, 40)
                  : variantLabel(variantUrl, bitrate);
              return [
                {
                  url: variantUrl,
                  ...(bitrate !== undefined ? { bitrate } : {}),
                  label,
                },
              ];
            })
          : [];
        const streams: StreamSource[] = Array.isArray(item.streams)
          ? item.streams.slice(0, 8).flatMap((stream): StreamSource[] => {
              if (!object(stream)) return [];
              const parsed = streamMediaURL(stream.url);
              return parsed ? [parsed] : [];
            })
          : [];
        return url || variants.length || streams.length
          ? [
              {
                kind: item.kind,
                url,
                variants,
                ...(streams.length ? { streams } : {}),
              },
            ]
          : [];
      })
    : [];
  return {
    id: v.id,
    author: a,
    text: v.text.slice(0, 100000),
    createdAt: validTimestamp(v.createdAt) ? v.createdAt : null,
    counts,
    photos,
    ...(media.length ? { media } : {}),
    observedAt: v.observedAt,
    viewsObservedAt:
      finite(v.viewsObservedAt) && v.viewsObservedAt <= v.observedAt
        ? v.viewsObservedAt
        : undefined,
    complete: v.complete === true,
    source: v.source === "graphql" ? "graphql" : "page",
    replyTo:
      typeof v.replyTo === "string" && /^\d{1,30}$/.test(v.replyTo)
        ? v.replyTo
        : null,
    conversationId:
      typeof v.conversationId === "string" &&
      /^\d{1,30}$/.test(v.conversationId)
        ? v.conversationId
        : null,
    url: `https://x.com/${a.handle}/status/${v.id}`,
  };
}
export function cleanCapabilities(v: unknown): Capabilities {
  return {
    reposts: object(v) && v.reposts === true,
    quotes: object(v) && v.quotes === true,
    grok: object(v) && v.grok === true,
    temporary: object(v) && v.temporary === true,
  };
}
export function cleanGraph(v: unknown): GraphPage | null {
  if (
    !object(v) ||
    !Array.isArray(v.relations) ||
    !validTimestamp(v.observedAt)
  )
    return null;
  const relations: Relation[] = v.relations
    .slice(0, 5000)
    .flatMap((r: unknown) => {
      if (!object(r)) return [];
      const a = author(r.author);
      if (!a) return [];
      if (r.kind === "repost")
        return [{ kind: "repost" as const, author: a } as Relation];
      const tweet = r.kind === "quote" ? cleanTweet(r.tweet) : null;
      return tweet
        ? [{ kind: "quote" as const, author: a, tweet } as Relation]
        : [];
    });
  return {
    relations,
    observedAt: v.observedAt,
    cursor:
      typeof v.cursor === "string" &&
      v.cursor.length > 0 &&
      v.cursor.length <= 4096
        ? v.cursor
        : null,
  };
}
export function cleanSnapshot(v: unknown): PageSnapshot | null {
  if (!object(v) || !Array.isArray(v.tweets)) return null;
  const tweets = v.tweets
      .slice(0, 1000)
      .flatMap((v: unknown) => cleanTweet(v) ?? []),
    streams = Array.isArray(v.streams)
      ? v.streams
          .slice(0, 64)
          .flatMap((s: unknown) =>
            object(s) ? (streamMediaURL(s.url) ?? []) : [],
          )
      : [],
    capabilities = cleanCapabilities(v.capabilities);
  const graph =
    object(v.graph) &&
    /^\d{1,30}$/.test(v.graph.id) &&
    ["repost", "quote"].includes(v.graph.kind)
      ? cleanGraph(v.graph.page)
      : null;
  return {
    tweets,
    ...(streams.length ? { streams } : {}),
    capabilities,
    ...(graph
      ? { graph: { id: v.graph.id, kind: v.graph.kind, page: graph } }
      : {}),
  };
}
export function cleanReply(v: unknown): Reply | null {
  if (!object(v)) return null;
  if (v.capabilities)
    return { capabilities: cleanCapabilities(v.capabilities) };
  if (v.page) {
    const page = cleanGraph(v.page);
    return page ? { page } : null;
  }
  return typeof v.text === "string" && v.text.length <= 200000
    ? { text: v.text }
    : null;
}
