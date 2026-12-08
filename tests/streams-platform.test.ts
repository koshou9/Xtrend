import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadStreamTrack, inspectStreams } from "../src/platform/streams";
import type { InspectedStreamTrack } from "../src/core/streams";

describe("platform streams without AbortSignal.any", () => {
  const originalAny = (AbortSignal as any).any;

  beforeEach(() => {
    (AbortSignal as any).any = undefined;
  });

  afterEach(() => {
    (AbortSignal as any).any = originalAny;
    vi.unstubAllGlobals();
  });

  it("inspects HLS manifests cleanly when AbortSignal.any is undefined and removes abort listener", async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const m3u8 = [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      "#EXT-X-TARGETDURATION:4",
      '#EXT-X-MAP:URI="init.mp4"',
      "#EXTINF:4.0,",
      "seg1.m4s",
      "#EXT-X-ENDLIST",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(m3u8, { status: 200 })),
    );

    const tracks = await inspectStreams(
      [
        {
          kind: "hls",
          url: "https://video.twimg.com/ext_tw_video/1/pu/pl/master.m3u8",
        },
      ],
      controller.signal,
    );
    expect(tracks).toHaveLength(1);
    expect(removeSpy).toHaveBeenCalled();
  });

  it("handles already-aborted signal and cleans up listener during downloadStreamTrack", async () => {
    const track: InspectedStreamTrack = {
      id: "hls:test",
      sourceKind: "hls",
      label: "720p",
      bandwidth: 1000,
      container: "ts",
      videoSegments: {
        segments: [
          {
            uri: "https://video.twimg.com/ext_tw_video/1/pu/vid/seg1.ts",
          },
        ],
      },
    };

    const aborted = new AbortController();
    aborted.abort(new DOMException("Aborted", "AbortError"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }),
    );

    await expect(
      downloadStreamTrack(track, "clip", undefined, aborted.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("downloads and cleans up caller abort listener on success with AbortSignal.any undefined", async () => {
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const click = vi.fn();
    const remove = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([0x47, 0, 0, 0]))),
    );
    vi.stubGlobal("document", {
      createElement: () => ({
        href: "",
        download: "",
        rel: "",
        style: {},
        click,
        remove,
      }),
      body: { appendChild: vi.fn() },
    });
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:test");
    URL.revokeObjectURL = vi.fn();

    try {
      const track: InspectedStreamTrack = {
        id: "hls:ts",
        sourceKind: "hls",
        label: "720p",
        bandwidth: 1000,
        container: "ts",
        videoSegments: {
          segments: [
            {
              uri: "https://video.twimg.com/ext_tw_video/1/pu/vid/seg1.ts",
            },
          ],
        },
      };
      const out = await downloadStreamTrack(
        track,
        "video",
        undefined,
        controller.signal,
      );
      expect(out).toBe("video.ts");
      expect(click).toHaveBeenCalledTimes(1);
      expect(addSpy).toHaveBeenCalled();
      expect(removeSpy).toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});
