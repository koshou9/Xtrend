import { describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  listeners: new Set<
    (delta: { id: number; state?: { current?: string } }) => void
  >(),
  download: vi.fn(),
  search: vi.fn(),
  erase: vi.fn(),
}));

vi.mock("wxt/browser", () => ({
  browser: {
    downloads: {
      download: mock.download,
      search: mock.search,
      erase: mock.erase,
      onChanged: {
        addListener: (
          fn: (delta: { id: number; state?: { current?: string } }) => void,
        ) => mock.listeners.add(fn),
        removeListener: (
          fn: (delta: { id: number; state?: { current?: string } }) => void,
        ) => mock.listeners.delete(fn),
      },
    },
  },
}));

import { normalizeTweet } from "../src/core/normalize";
import { cleanTweet } from "../src/core/wire";
import {
  downloadCandidates,
  mediaFilename,
  tweetMedia,
  validateDownloadRequest,
} from "../src/core/images";
import { Workspace } from "../src/content/model";
import { defaultSettings } from "../src/core/settings";
import { downloadMedia } from "../src/platform/downloads";
import { NOW, rawTweet } from "./fixtures";
import { readArticle } from "../src/content/dom";

const memory = () => {
  const data = new Map<string, unknown>();
  return {
    get: async (k: string) => structuredClone(data.get(k)),
    set: async (k: string, v: unknown) => {
      data.set(k, structuredClone(v));
    },
    remove: async (k: string) => {
      data.delete(k);
    },
  };
};

describe("media extraction, validation and downloads", () => {
  it("extracts photos, GIFs and sorted MP4 video variants while filtering HLS and foreign hosts", () => {
    const raw = rawTweet();
    (raw.legacy as any).extended_entities = {
      media: [
        {
          type: "photo",
          media_url_https: "https://pbs.twimg.com/media/pic1.jpg",
        },
        {
          type: "animated_gif",
          media_url_https: "https://pbs.twimg.com/tweet_video_thumb/gif1.jpg",
          video_info: {
            variants: [
              {
                bitrate: 0,
                content_type: "video/mp4",
                url: "https://video.twimg.com/tweet_video/gif1.mp4",
              },
            ],
          },
        },
        {
          type: "video",
          media_url_https: "https://pbs.twimg.com/ext_tw_video_thumb/vid1.jpg",
          video_info: {
            variants: [
              {
                content_type: "application/x-mpegURL",
                url: "https://video.twimg.com/ext_tw_video/1/pl/master.m3u8",
              },
              {
                bitrate: 832000,
                content_type: "video/mp4",
                url: "https://video.twimg.com/ext_tw_video/1/vid/avc1/640x360/low.mp4",
              },
              {
                bitrate: 2176000,
                content_type: "video/mp4",
                url: "https://video.twimg.com/ext_tw_video/1/vid/avc1/1280x720/hd.mp4",
              },
              {
                bitrate: 9999999,
                content_type: "video/mp4",
                url: "https://evil.test/steal.mp4",
              },
            ],
          },
        },
      ],
    };
    const tweet = normalizeTweet(raw, NOW)!;
    expect(tweet.photos).toEqual(["https://pbs.twimg.com/media/pic1.jpg"]);
    expect(tweet.media).toHaveLength(3);
    expect(tweet.media?.[1]).toEqual({
      kind: "gif",
      url: "https://pbs.twimg.com/tweet_video_thumb/gif1.jpg",
      variants: [
        {
          url: "https://video.twimg.com/tweet_video/gif1.mp4",
          bitrate: 0,
          label: "MP4",
        },
      ],
    });
    expect(tweet.media?.[2]?.kind).toBe("video");
    expect(tweet.media?.[2]?.variants).toEqual([
      {
        url: "https://video.twimg.com/ext_tw_video/1/vid/avc1/1280x720/hd.mp4",
        bitrate: 2176000,
        label: "1280×720 · 2.2 Mbps",
      },
      {
        url: "https://video.twimg.com/ext_tw_video/1/vid/avc1/640x360/low.mp4",
        bitrate: 832000,
        label: "640×360 · 0.8 Mbps",
      },
    ]);
  });

  it("retains video entry with poster when only segmented HLS stream is present", () => {
    const raw = rawTweet();
    (raw.legacy as any).extended_entities = {
      media: [
        {
          type: "video",
          media_url_https: "https://pbs.twimg.com/ext_tw_video_thumb/live.jpg",
          video_info: {
            variants: [
              {
                content_type: "application/x-mpegURL",
                url: "https://video.twimg.com/ext_tw_video/2/pl/live.m3u8",
              },
            ],
          },
        },
      ],
    };
    const tweet = normalizeTweet(raw, NOW)!;
    expect(tweet.media).toEqual([
      {
        kind: "video",
        url: "https://pbs.twimg.com/ext_tw_video_thumb/live.jpg",
        variants: [],
        streams: [
          {
            kind: "hls",
            url: "https://video.twimg.com/ext_tw_video/2/pl/live.m3u8",
          },
        ],
      },
    ]);
  });

  it("strips untrusted media URLs at the wire boundary", () => {
    const base = normalizeTweet(rawTweet(), NOW)!;
    const cleaned = cleanTweet({
      ...base,
      media: [
        {
          kind: "video",
          url: "https://evil.test/thumb.jpg",
          variants: [
            { url: "https://evil.test/bad.mp4", bitrate: 500 },
            {
              url: "https://video.twimg.com/ext_tw_video/1/vid/avc1/720x1280/ok.mp4",
              bitrate: 900000,
            },
          ],
        },
      ],
    })!;
    expect(cleaned.media).toEqual([
      {
        kind: "video",
        url: "",
        variants: [
          {
            url: "https://video.twimg.com/ext_tw_video/1/vid/avc1/720x1280/ok.mp4",
            bitrate: 900000,
            label: "720×1280 · 0.9 Mbps",
          },
        ],
      },
    ]);
  });

  it("preserves GraphQL video variants when subsequent DOM rescans report only placeholders", () => {
    const model = new Workspace(
      defaultSettings("en"),
      memory(),
      async () => {},
      {
        jump: () => false,
        back: () => {},
        fill: () => false,
      },
    );
    try {
      const gql = {
        ...normalizeTweet(rawTweet(), NOW)!,
        media: [
          {
            kind: "video" as const,
            url: "https://pbs.twimg.com/ext_tw_video_thumb/v.jpg",
            variants: [
              {
                url: "https://video.twimg.com/ext_tw_video/1/vid/avc1/1280x720/v.mp4",
                bitrate: 2000000,
                label: "1280×720 · 2.0 Mbps",
              },
            ],
          },
        ],
      };
      model.upsert(gql, true);
      model.upsert(
        {
          ...gql,
          source: "page",
          observedAt: NOW + 5000,
          media: [
            {
              kind: "video",
              url: "https://pbs.twimg.com/ext_tw_video_thumb/v.jpg",
              variants: [],
            },
          ],
        },
        true,
      );
      expect(model.get(gql.id)?.media?.[0]?.variants).toHaveLength(1);
    } finally {
      model.destroy();
    }
  });

  it("excludes quoted tweet media from outer article DOM extraction", () => {
    const quotedCard = {
      querySelector: (sel: string) => (sel.includes("User-Name") ? {} : null),
    };
    const makeEl = (props: Record<string, unknown>, quoted = false) => ({
      ...props,
      closest: (sel: string) => {
        if (sel === '[role="link"]') return quoted ? quotedCard : null;
        return null;
      },
    });
    const photoMain = makeEl({
      currentSrc: "https://pbs.twimg.com/media/main.jpg?format=png&name=small",
      src: "",
    });
    const photoQuoted = makeEl(
      {
        currentSrc: "https://pbs.twimg.com/media/quoted.jpg",
        src: "",
      },
      true,
    );
    const gifVideo = makeEl({
      currentSrc: "https://video.twimg.com/tweet_video/anim.mp4",
      src: "",
      poster: "https://pbs.twimg.com/tweet_video_thumb/anim.jpg",
    });
    const authorLink = {
      getAttribute: () => "/author_one",
      textContent: "Author One",
    };
    const timeEl = {
      getAttribute: () => "2026-10-24T00:00:00Z",
      closest: () => ({ getAttribute: () => "/author_one/status/555" }),
    };
    const article = {
      querySelector: (sel: string) => {
        if (sel === "time") return timeEl;
        if (sel === '[data-testid="User-Name"]')
          return { querySelector: () => authorLink };
        if (sel === '[data-testid="tweetText"]')
          return { textContent: "hello" };
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel === '[data-testid="tweetPhoto"] img')
          return [photoMain, photoQuoted];
        if (sel === "video") return [gifVideo];
        return [];
      },
    } as unknown as Element;
    const parsed = readArticle(article)!;
    expect(parsed.photos).toEqual([
      "https://pbs.twimg.com/media/main.jpg?format=png&name=small",
    ]);
    expect(tweetMedia(parsed)).toHaveLength(2);
    expect(tweetMedia(parsed)[1]?.kind).toBe("gif");
    expect(tweetMedia(parsed)[1]?.variants[0]?.url).toBe(
      "https://video.twimg.com/tweet_video/anim.mp4",
    );
  });

  it("does not duplicate nested X GIF tweetPhoto thumbs and videoPlayer/videoComponent containers", () => {
    const thumbImg = {
      currentSrc: "https://pbs.twimg.com/tweet_video_thumb/gif123.jpg",
      src: "",
      closest: (sel: string) =>
        sel === '[data-testid="tweetPhoto"]'
          ? { querySelector: () => ({}) }
          : null,
    };
    const videoPlayer = {
      closest: () => null,
      contains: (node: unknown) => node === videoComp || node === gifVideo,
      querySelector: () => thumbImg,
    };
    const videoComp = {
      closest: () => null,
      contains: (node: unknown) => node === gifVideo,
      querySelector: () => thumbImg,
    };
    const gifVideo = {
      currentSrc: "https://video.twimg.com/tweet_video/gif123.mp4",
      src: "",
      poster: "https://pbs.twimg.com/tweet_video_thumb/gif123.jpg",
      closest: (sel: string) => {
        if (sel === '[data-testid="videoPlayer"]') return videoPlayer;
        if (sel === '[data-testid="videoComponent"]') return videoComp;
        return null;
      },
    };
    const authorLink = {
      getAttribute: () => "/gif_author",
      textContent: "GIF Author",
    };
    const timeEl = {
      getAttribute: () => "2026-12-07T00:00:00Z",
      closest: () => ({ getAttribute: () => "/gif_author/status/777" }),
    };
    const article = {
      querySelector: (sel: string) => {
        if (sel === "time") return timeEl;
        if (sel === '[data-testid="User-Name"]')
          return { querySelector: () => authorLink };
        if (sel === '[data-testid="tweetText"]') return { textContent: "gif" };
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel === '[data-testid="tweetPhoto"] img') return [thumbImg];
        if (sel === "video") return [gifVideo];
        if (
          sel === '[data-testid="videoPlayer"], [data-testid="videoComponent"]'
        )
          return [videoPlayer, videoComp];
        return [];
      },
    } as unknown as Element;
    const parsed = readArticle(article)!;
    expect(parsed.photos).toEqual([]);
    expect(tweetMedia(parsed)).toEqual([
      {
        kind: "gif",
        url: "https://pbs.twimg.com/tweet_video_thumb/gif123.jpg",
        variants: [
          {
            url: "https://video.twimg.com/tweet_video/gif123.mp4",
            label: "MP4",
          },
        ],
      },
    ]);
  });

  it("builds safe filenames and rejects non-official download URLs or traversal names", () => {
    const t = normalizeTweet(rawTweet("987654321"), NOW)!;
    expect(
      mediaFilename(
        t,
        0,
        "https://pbs.twimg.com/media/abc?format=webp&name=orig",
        "photo",
      ),
    ).toBe("xtrend-fieldnotes_demo-987654321-1.webp");
    expect(
      mediaFilename(
        t,
        1,
        "https://video.twimg.com/ext_tw_video/1/v.mp4?tag=12",
        "video",
      ),
    ).toBe("xtrend-fieldnotes_demo-987654321-2.mp4");
    expect(
      downloadCandidates({
        kind: "photo",
        url: "https://pbs.twimg.com/media/abc.jpg",
        variants: [],
      })[0],
    ).toContain("name=4096x4096");
    expect(() =>
      validateDownloadRequest({
        urls: ["https://evil.test/file.mp4"],
        filename: "xtrend-user-1-1.mp4",
      }),
    ).toThrow("invalidRequest");
    expect(() =>
      validateDownloadRequest({
        urls: ["https://pbs.twimg.com/media/ok.jpg"],
        filename: "../escape.jpg",
      }),
    ).toThrow("invalidRequest");
  });

  it("falls back to next photo resolution candidate when a higher candidate is interrupted", async () => {
    mock.listeners.clear();
    mock.download.mockReset();
    mock.search.mockReset();
    mock.erase.mockReset();
    let nextId = 10;
    mock.download.mockImplementation(async () => ++nextId);
    mock.search.mockImplementation(async ({ id }: { id: number }) => [
      { id, state: id === 11 ? "interrupted" : "complete" },
    ]);
    mock.erase.mockResolvedValue([]);

    const id = await downloadMedia(
      [
        "https://pbs.twimg.com/media/a?format=jpg&name=4096x4096",
        "https://pbs.twimg.com/media/a?format=jpg&name=orig",
      ],
      "xtrend-user-1-1.jpg",
    );
    expect(id).toBe(12);
    expect(mock.erase).toHaveBeenCalledWith({ id: 11 });
    expect(mock.download).toHaveBeenCalledTimes(2);
  });
});
