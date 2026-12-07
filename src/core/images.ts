import type { MediaItem, Tweet } from "./types";

export function profileImageURL(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      ((url.hostname === "pbs.twimg.com" &&
        url.pathname.startsWith("/profile_images/")) ||
        (url.hostname === "abs.twimg.com" &&
          url.pathname.startsWith("/sticky/default_profile_images/")))
    )
      return url.href;
  } catch {
    /* Ignore untrusted image addresses. */
  }
}

export function highResolutionCandidates(source: string): string[] {
  try {
    const url = new URL(source);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "pbs.twimg.com" ||
      !url.pathname.startsWith("/media/")
    )
      return [source];
    const extension = url.pathname.match(/\.(jpg|jpeg|png|webp)$/i)?.[1];
    if (extension) {
      url.pathname = url.pathname.replace(/\.(jpg|jpeg|png|webp)$/i, "");
      url.searchParams.set("format", extension.toLowerCase());
    }
    if (!url.searchParams.has("format")) return [source];
    return [
      ...new Set(
        ["4096x4096", "orig", "large"]
          .map((name) => {
            const candidate = new URL(url);
            candidate.searchParams.set("name", name);
            return candidate.href;
          })
          .concat(source),
      ),
    ];
  } catch {
    return [source];
  }
}
export function mediaImageURL(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2000) return;
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.hostname === "pbs.twimg.com" &&
      /^\/(?:media|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb)\//.test(
        url.pathname,
      )
    )
      return url.href;
  } catch {
    /* Ignore untrusted media addresses. */
  }
}
export function videoMediaURL(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2000) return;
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      (url.hostname === "video.twimg.com" ||
        url.hostname.endsWith(".video.twimg.com"))
    )
      return url.href;
  } catch {
    /* Ignore untrusted video addresses. */
  }
}
export function streamMediaURL(
  value: unknown,
): { kind: "hls" | "dash"; url: string } | undefined {
  const url = videoMediaURL(value);
  if (!url) return;
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith(".m3u8")) return { kind: "hls", url };
  if (pathname.endsWith(".mpd")) return { kind: "dash", url };
}
export function extractMediaId(url: string): string | null {
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(
      /\/(?:ext_tw_video|amplify_video|tweet_video|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/(\d+)/,
    );
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}
export function variantLabel(url: string, bitrate?: number): string {
  try {
    const res = new URL(url).pathname.match(/\b(\d{2,5})x(\d{2,5})\b/);
    const mbps =
      typeof bitrate === "number" && Number.isFinite(bitrate) && bitrate > 0
        ? `${(bitrate / 1_000_000).toFixed(1)} Mbps`
        : "";
    if (res)
      return mbps ? `${res[1]}×${res[2]} · ${mbps}` : `${res[1]}×${res[2]}`;
    return mbps || "MP4";
  } catch {
    return "MP4";
  }
}
export function tweetMedia(
  tweet: Pick<Tweet, "photos" | "media">,
): MediaItem[] {
  if (tweet.media?.length) return tweet.media;
  return tweet.photos.map((url) => ({
    kind: "photo",
    url,
    variants: [],
  }));
}
export function downloadCandidates(
  item: MediaItem,
  selectedUrl?: string,
): string[] {
  if (item.kind === "photo") return highResolutionCandidates(item.url);
  if (selectedUrl) {
    const valid = videoMediaURL(selectedUrl) ?? mediaImageURL(selectedUrl);
    return valid ? [valid] : [];
  }
  if (item.variants.length) return [item.variants[0]!.url];
  return item.url ? [item.url] : [];
}
export function mediaFilename(
  tweet: Pick<Tweet, "id" | "author"> | undefined,
  index: number,
  url: string,
  kind: MediaItem["kind"],
  isPoster = false,
): string {
  const handle = tweet?.author.handle.replace(/[^A-Za-z0-9_]/g, "") || "post";
  const id = tweet?.id.replace(/\D/g, "") || "0";
  const seq = Math.max(1, Math.min(999, Math.floor(index) + 1));
  let ext = kind !== "photo" && !isPoster ? "mp4" : "jpg";
  if (kind === "photo" || isPoster) {
    try {
      const parsed = new URL(url);
      const rawExt =
        parsed.searchParams.get("format") ??
        parsed.pathname.match(/\.(jpg|jpeg|png|webp)$/i)?.[1];
      if (rawExt && /^(jpg|jpeg|png|webp)$/i.test(rawExt))
        ext = rawExt.toLowerCase();
    } catch {
      /* Default extension stays safe. */
    }
  }
  return `xtrend-${handle.slice(0, 50)}-${id.slice(0, 30)}-${seq}.${ext}`;
}
export function validateDownloadRequest(value: unknown): {
  urls: string[];
  filename: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalidRequest");
  const v = value as { urls?: unknown; filename?: unknown };
  if (
    !Array.isArray(v.urls) ||
    !v.urls.length ||
    v.urls.length > 6 ||
    typeof v.filename !== "string" ||
    !/^xtrend-[A-Za-z0-9_]{1,50}-\d{1,30}-\d{1,3}\.(?:jpg|jpeg|png|webp|mp4|ts)$/.test(
      v.filename,
    )
  )
    throw new Error("invalidRequest");
  const urls = v.urls.map((u) => {
    const valid = mediaImageURL(u) ?? videoMediaURL(u);
    if (!valid) throw new Error("invalidRequest");
    return valid;
  });
  return { urls, filename: v.filename };
}
export function zoomAt(
  transform: { x: number; y: number; scale: number },
  factor: number,
  point: { x: number; y: number },
) {
  const scale = Math.max(0.05, Math.min(16, transform.scale * factor)),
    ratio = scale / transform.scale;
  return {
    x: point.x - (point.x - transform.x) * ratio,
    y: point.y - (point.y - transform.y) * ratio,
    scale,
  };
}
