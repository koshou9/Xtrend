import { describe, expect, it, vi } from "vitest";
import { extractMediaId, streamMediaURL } from "../src/core/images";
import { normalizeTweet } from "../src/core/normalize";
import { cleanSnapshot, cleanTweet } from "../src/core/wire";
import { muxFmp4, parseDashMpd, parseHlsPlaylist } from "../src/core/streams";
import { downloadStreamTrack, inspectStreams } from "../src/platform/streams";
import { Workspace } from "../src/content/model";
import { allowedURL } from "../src/page/observer";
import { defaultSettings } from "../src/core/settings";

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function makeFullBox(
  type: string,
  version: number,
  flags: number,
  body: Uint8Array,
): Uint8Array {
  const payload = new Uint8Array(4 + body.length);
  const view = new DataView(payload.buffer);
  view.setUint32(0, ((version & 0xff) << 24) | (flags & 0xffffff));
  payload.set(body, 4);
  return makeBox(type, payload);
}

function makeSyntheticInit(trackId: number): Uint8Array {
  const ftyp = makeBox("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x35]));
  const mvhdBody = new Uint8Array(96);
  new DataView(mvhdBody.buffer).setUint32(92, trackId + 1);
  const mvhd = makeFullBox("mvhd", 0, 0, mvhdBody);

  const tkhdBody = new Uint8Array(80);
  new DataView(tkhdBody.buffer).setUint32(8, trackId);
  const tkhd = makeFullBox("tkhd", 0, 7, tkhdBody);
  const trak = makeBox("trak", tkhd);

  const trexBody = new Uint8Array(20);
  new DataView(trexBody.buffer).setUint32(0, trackId);
  new DataView(trexBody.buffer).setUint32(4, 1);
  const trex = makeFullBox("trex", 0, 0, trexBody);
  const mvex = makeBox("mvex", trex);

  const moovPayload = new Uint8Array(mvhd.length + trak.length + mvex.length);
  moovPayload.set(mvhd, 0);
  moovPayload.set(trak, mvhd.length);
  moovPayload.set(mvex, mvhd.length + trak.length);
  const moov = makeBox("moov", moovPayload);

  const out = new Uint8Array(ftyp.length + moov.length);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  return out;
}

function makeSyntheticSegment(
  trackId: number,
  seq: number,
  samplePayload: number[],
): Uint8Array {
  const mfhdBody = new Uint8Array(4);
  new DataView(mfhdBody.buffer).setUint32(0, seq);
  const mfhd = makeFullBox("mfhd", 0, 0, mfhdBody);

  const tfhdBody = new Uint8Array(4);
  new DataView(tfhdBody.buffer).setUint32(0, trackId);
  const tfhd = makeFullBox("tfhd", 0, 0x020000, tfhdBody);

  const trunBody = new Uint8Array(12);
  const trunView = new DataView(trunBody.buffer);
  trunView.setUint32(0, 1); // sample_count
  trunView.setInt32(4, 999); // deliberately stale data_offset to verify patching
  trunView.setUint32(8, samplePayload.length);
  const trun = makeFullBox("trun", 0, 0x000201, trunBody);

  const trafPayload = new Uint8Array(tfhd.length + trun.length);
  trafPayload.set(tfhd, 0);
  trafPayload.set(trun, tfhd.length);
  const traf = makeBox("traf", trafPayload);

  const moofPayload = new Uint8Array(mfhd.length + traf.length);
  moofPayload.set(mfhd, 0);
  moofPayload.set(traf, mfhd.length);
  const moof = makeBox("moof", moofPayload);
  const mdat = makeBox("mdat", new Uint8Array(samplePayload));

  const out = new Uint8Array(moof.length + mdat.length);
  out.set(moof, 0);
  out.set(mdat, moof.length);
  return out;
}

function readTopBoxes(bytes: Uint8Array) {
  const result: { type: string; offset: number; size: number }[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = 0;
  while (cursor + 8 <= bytes.length) {
    const size = view.getUint32(cursor);
    const type = String.fromCharCode(
      bytes[cursor + 4]!,
      bytes[cursor + 5]!,
      bytes[cursor + 6]!,
      bytes[cursor + 7]!,
    );
    result.push({ type, offset: cursor, size });
    cursor += size;
  }
  return result;
}

describe("HLS & DASH stream extraction and parsing", () => {
  it("parses HLS master playlist with separate audio renditions and relative URLs", () => {
    const base =
      "https://video.twimg.com/amplify_video/212970/pl/master.m3u8?tag=16";
    const manifest = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,URI="/amplify_video/212970/pl/mp4a/128000/a.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=832000,RESOLUTION=540x960,CODECS="avc1.4d401f",AUDIO="audio"',
      "/amplify_video/212970/pl/avc1/540x960/low.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=2176000,RESOLUTION=720x1280,CODECS="avc1.640020",AUDIO="audio"',
      "avc1/720x1280/high.m3u8",
    ].join("\n");

    const parsed = parseHlsPlaylist(manifest, base);
    expect(parsed.kind).toBe("master");
    if (parsed.kind !== "master") return;
    expect(parsed.audio).toHaveLength(1);
    expect(parsed.audio[0]?.uri).toBe(
      "https://video.twimg.com/amplify_video/212970/pl/mp4a/128000/a.m3u8",
    );
    expect(parsed.variants.map((v) => v.label)).toEqual([
      "720×1280 · 2.2 Mbps · HLS",
      "540×960 · 0.8 Mbps · HLS",
    ]);
    expect(parsed.variants[0]?.uri).toBe(
      "https://video.twimg.com/amplify_video/212970/pl/avc1/720x1280/high.m3u8",
    );
  });

  it("parses HLS fMP4 and TS media playlists and rejects encrypted or untrusted assets", () => {
    const base =
      "https://video.twimg.com/amplify_video/212970/pl/avc1/720x1280/v.m3u8";
    const fmp4 = [
      "#EXTM3U",
      "#EXT-X-VERSION:6",
      '#EXT-X-MAP:URI="/amplify_video/212970/vid/init.mp4"',
      "#EXTINF:3.000,",
      "/amplify_video/212970/vid/seg1.m4s",
      "#EXTINF:2.500,",
      "#EXT-X-BYTERANGE:1024@512",
      "/amplify_video/212970/vid/seg2.m4s",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const parsedFmp4 = parseHlsPlaylist(fmp4, base);
    expect(parsedFmp4.kind).toBe("media");
    if (parsedFmp4.kind === "media") {
      expect(parsedFmp4.container).toBe("fmp4");
      expect(parsedFmp4.init?.uri).toBe(
        "https://video.twimg.com/amplify_video/212970/vid/init.mp4",
      );
      expect(parsedFmp4.segments).toHaveLength(2);
      expect(parsedFmp4.segments[1]?.byteRange).toEqual({
        start: 512,
        end: 1535,
      });
    }

    const encrypted =
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://video.twimg.com/k"\n#EXTINF:2,\na.ts\n';
    expect(() => parseHlsPlaylist(encrypted, base)).toThrow("encryptedStream");

    const evilSeg = "#EXTM3U\n#EXTINF:2,\nhttps://evil.test/track.ts\n";
    expect(() => parseHlsPlaylist(evilSeg, base)).toThrow(
      "untrustedStreamAsset",
    );
  });

  it("parses DASH MPD manifests across SegmentTimeline and number templates", () => {
    const base = "https://video.twimg.com/ext_tw_video/99/pl/manifest.mpd";
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD mediaPresentationDuration="PT6S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="/ext_tw_video/99/vid/$RepresentationID$/init.mp4" media="/ext_tw_video/99/vid/$RepresentationID$/seg-$Time$.m4s">
        <SegmentTimeline>
          <S t="0" d="3000" r="1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="720p" width="1280" height="720" bandwidth="2000000"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" startNumber="1" duration="3000" initialization="/ext_tw_video/99/aud/init.mp4" media="/ext_tw_video/99/aud/seg-$Number%03d$.m4s"/>
      <Representation id="aac" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseDashMpd(mpd, base);
    expect(parsed.durationSeconds).toBe(6);
    expect(parsed.tracks).toHaveLength(2);
    const vid = parsed.tracks.find((t) => t.mediaType === "video")!;
    const aud = parsed.tracks.find((t) => t.mediaType === "audio")!;
    expect(vid.label).toBe("1280×720 · 2.0 Mbps · DASH");
    expect(vid.init?.uri).toBe(
      "https://video.twimg.com/ext_tw_video/99/vid/720p/init.mp4",
    );
    expect(vid.segments.map((s) => s.uri)).toEqual([
      "https://video.twimg.com/ext_tw_video/99/vid/720p/seg-0.m4s",
      "https://video.twimg.com/ext_tw_video/99/vid/720p/seg-3000.m4s",
    ]);
    expect(aud.segments.map((s) => s.uri)).toEqual([
      "https://video.twimg.com/ext_tw_video/99/aud/seg-001.m4s",
      "https://video.twimg.com/ext_tw_video/99/aud/seg-002.m4s",
    ]);
  });

  it("muxes separate video and audio fMP4 tracks with consistent track IDs, mfhd sequences, and trun data offsets", () => {
    const vInit = makeSyntheticInit(1);
    const aInit = makeSyntheticInit(1); // intentionally colliding track_ID = 1
    const vSeg1 = makeSyntheticSegment(1, 1, [1, 2, 3, 4]);
    const aSeg1 = makeSyntheticSegment(1, 1, [5, 6, 7]);

    const parts = muxFmp4(vInit, [vSeg1], aInit, [aSeg1]);
    const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of parts) {
      combined.set(part, offset);
      offset += part.length;
    }

    const boxes = readTopBoxes(combined);
    expect(boxes.map((b) => b.type)).toEqual([
      "ftyp",
      "moov",
      "moof",
      "mdat",
      "moof",
      "mdat",
    ]);

    const moovBox = boxes[1]!;
    const moovInner = readTopBoxes(
      combined.slice(moovBox.offset + 8, moovBox.offset + moovBox.size),
    );
    expect(moovInner.filter((b) => b.type === "trak")).toHaveLength(2);
    const mvexBox = moovInner.find((b) => b.type === "mvex")!;
    const mvexStart = moovBox.offset + 8 + mvexBox.offset + 8;
    const mvexInner = readTopBoxes(
      combined.slice(mvexStart, mvexStart + mvexBox.size - 8),
    );
    expect(mvexInner.filter((b) => b.type === "trex")).toHaveLength(2);

    const view = new DataView(combined.buffer);
    // Video moof (box index 2) followed by mdat (index 3)
    const vMoof = boxes[2]!;
    const vMoofInner = readTopBoxes(
      combined.slice(vMoof.offset + 8, vMoof.offset + vMoof.size),
    );
    const vMfhd = vMoofInner.find((b) => b.type === "mfhd")!;
    expect(view.getUint32(vMoof.offset + 8 + vMfhd.offset + 12)).toBe(1);
    const vTraf = vMoofInner.find((b) => b.type === "traf")!;
    const vTrafInner = readTopBoxes(
      combined.slice(
        vMoof.offset + 8 + vTraf.offset + 8,
        vMoof.offset + 8 + vTraf.offset + vTraf.size,
      ),
    );
    const vTfhd = vTrafInner.find((b) => b.type === "tfhd")!;
    expect(
      view.getUint32(vMoof.offset + 8 + vTraf.offset + 8 + vTfhd.offset + 12),
    ).toBe(1);
    const vTrun = vTrafInner.find((b) => b.type === "trun")!;
    expect(
      view.getInt32(vMoof.offset + 8 + vTraf.offset + 8 + vTrun.offset + 16),
    ).toBe(vMoof.size + 8);

    // Audio moof (box index 4) gets track_ID = 2, seq = 2, and patched data_offset
    const aMoof = boxes[4]!;
    const aMoofInner = readTopBoxes(
      combined.slice(aMoof.offset + 8, aMoof.offset + aMoof.size),
    );
    const aMfhd = aMoofInner.find((b) => b.type === "mfhd")!;
    expect(view.getUint32(aMoof.offset + 8 + aMfhd.offset + 12)).toBe(2);
    const aTraf = aMoofInner.find((b) => b.type === "traf")!;
    const aTrafInner = readTopBoxes(
      combined.slice(
        aMoof.offset + 8 + aTraf.offset + 8,
        aMoof.offset + 8 + aTraf.offset + aTraf.size,
      ),
    );
    const aTfhd = aTrafInner.find((b) => b.type === "tfhd")!;
    expect(
      view.getUint32(aMoof.offset + 8 + aTraf.offset + 8 + aTfhd.offset + 12),
    ).toBe(2);
    const aTrun = aTrafInner.find((b) => b.type === "trun")!;
    expect(
      view.getInt32(aMoof.offset + 8 + aTraf.offset + 8 + aTrun.offset + 16),
    ).toBe(aMoof.size + 8);
  });

  it("extracts DASH/HLS streams through normalizeTweet, cleanTweet, and live Workspace stream observation", () => {
    expect(
      streamMediaURL("https://video.twimg.com/amplify_video/55/pl/a.mpd"),
    ).toEqual({
      kind: "dash",
      url: "https://video.twimg.com/amplify_video/55/pl/a.mpd",
    });
    expect(
      extractMediaId(
        "https://pbs.twimg.com/amplify_video_thumb/2129702399698956288/img/a.jpg",
      ),
    ).toBe("2129702399698956288");

    const cleaned = cleanSnapshot({
      tweets: [],
      streams: [
        {
          kind: "hls",
          url: "https://video.twimg.com/ext_tw_video/777/pl/master.m3u8",
        },
        { kind: "hls", url: "https://evil.test/bad.m3u8" },
      ],
      capabilities: {
        reposts: true,
        quotes: true,
        grok: true,
        temporary: true,
      },
    });
    expect(cleaned?.streams).toEqual([
      {
        kind: "hls",
        url: "https://video.twimg.com/ext_tw_video/777/pl/master.m3u8",
      },
    ]);

    const raw = {
      rest_id: "100",
      legacy: {
        full_text: "stream test",
        favorite_count: 1,
        retweet_count: 0,
        reply_count: 0,
        bookmark_count: 0,
        extended_entities: {
          media: [
            {
              type: "video",
              media_url_https:
                "https://pbs.twimg.com/ext_tw_video_thumb/777/img/poster.jpg",
              video_info: { variants: [] },
            },
          ],
        },
      },
      core: {
        user_results: {
          result: {
            rest_id: "1",
            legacy: { name: "A", screen_name: "alice" },
          },
        },
      },
    };
    const tweet = normalizeTweet(raw, 1000)!;
    const wire = cleanTweet({
      ...tweet,
      media: [
        {
          kind: "video",
          url: "https://pbs.twimg.com/ext_tw_video_thumb/777/img/poster.jpg",
          variants: [],
          streams: [
            { kind: "hls", url: "https://evil.test/steal.m3u8" },
            {
              kind: "dash",
              url: "https://video.twimg.com/ext_tw_video/777/pl/a.mpd",
            },
          ],
        },
      ],
    })!;
    expect(wire.media?.[0]?.streams).toEqual([
      {
        kind: "dash",
        url: "https://video.twimg.com/ext_tw_video/777/pl/a.mpd",
      },
    ]);

    const mem = new Map<string, unknown>();
    const model = new Workspace(
      defaultSettings("en"),
      {
        get: async (k) => mem.get(k),
        set: async (k, v) => {
          mem.set(k, v);
        },
        remove: async (k) => {
          mem.delete(k);
        },
      },
      async () => {},
      { jump: () => false, back: () => {}, fill: () => false },
    );
    try {
      model.upsert(tweet, true);
      expect(model.get("100")?.media?.[0]?.streams).toBeUndefined();
      model.ingest({
        tweets: [],
        streams: [
          {
            kind: "hls",
            url: "https://video.twimg.com/ext_tw_video/777/pl/master.m3u8",
          },
        ],
        capabilities: {
          reposts: false,
          quotes: false,
          grok: false,
          temporary: false,
        },
      });
      expect(model.get("100")?.media?.[0]?.streams).toEqual([
        {
          kind: "hls",
          url: "https://video.twimg.com/ext_tw_video/777/pl/master.m3u8",
        },
      ]);
    } finally {
      model.destroy();
    }
  });

  it("supports DASH startNumber=0, rejects untrusted BaseURLs, and reports nested ContentProtection", () => {
    const base = "https://video.twimg.com/ext_tw_video/99/pl/manifest.mpd";
    const mpdZero = `<?xml version="1.0" encoding="UTF-8"?>
<MPD mediaPresentationDuration="PT6S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" startNumber="0" duration="3000" media="/ext_tw_video/99/vid/seg-$Number$.m4s"/>
      <Representation id="720p" width="1280" height="720" bandwidth="2000000"/>
    </AdaptationSet>
  </Period>
</MPD>`;
    const parsed = parseDashMpd(mpdZero, base);
    expect(parsed.tracks[0]?.segments.map((s) => s.uri)).toEqual([
      "https://video.twimg.com/ext_tw_video/99/vid/seg-0.m4s",
      "https://video.twimg.com/ext_tw_video/99/vid/seg-1.m4s",
    ]);

    const evilBaseMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD>
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="1" width="640" height="360" bandwidth="500000">
        <BaseURL>https://evil.test/steal.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    expect(() => parseDashMpd(evilBaseMpd, base)).toThrow(
      "untrustedStreamAsset",
    );

    const drmAdaptMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD mediaPresentationDuration="PT3S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="1" width="640" height="360" bandwidth="500000">
        <BaseURL>v.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    expect(() => parseDashMpd(drmAdaptMpd, base)).toThrow("encryptedStream");

    const drmRepMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD mediaPresentationDuration="PT3S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="1" width="640" height="360" bandwidth="500000">
        <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
        <BaseURL>v.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    expect(() => parseDashMpd(drmRepMpd, base)).toThrow("encryptedStream");
  });

  it("shares mdat buffer zero-copy in muxFmp4", () => {
    const vInit = makeSyntheticInit(1);
    const aInit = makeSyntheticInit(1);
    const vSeg1 = makeSyntheticSegment(1, 1, [1, 2, 3, 4]);
    const aSeg1 = makeSyntheticSegment(1, 1, [5, 6, 7]);
    const parts = muxFmp4(vInit, [vSeg1], aInit, [aSeg1]);
    expect(parts[3]!.buffer).toBe(vSeg1.buffer);
    expect(parts[5]!.buffer).toBe(aSeg1.buffer);
  });

  it("deduplicates standalone HLS media playlists when master variants are inspected", async () => {
    const masterUrl = "https://video.twimg.com/ext_tw_video/10/pl/master.m3u8";
    const subUrl =
      "https://video.twimg.com/ext_tw_video/10/pl/avc1/1280x720/hd.m3u8";
    const masterText = [
      "#EXTM3U",
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.640020"',
      subUrl,
    ].join("\n");
    const mediaText = [
      "#EXTM3U",
      "#EXTINF:3.0,",
      "https://video.twimg.com/ext_tw_video/10/vid/1.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === masterUrl) return new Response(masterText, { status: 200 });
      if (url === subUrl) return new Response(mediaText, { status: 200 });
      return new Response("", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const combined = await inspectStreams([
        { kind: "hls", url: masterUrl },
        { kind: "hls", url: subUrl },
      ]);
      expect(combined).toHaveLength(1);
      expect(combined[0]?.label).toBe("1280×720 · 2.0 Mbps · HLS");

      const standaloneOnly = await inspectStreams([
        { kind: "hls", url: subUrl },
      ]);
      expect(standaloneOnly).toHaveLength(1);
      expect(standaloneOnly[0]?.label).toBe("HLS (1)");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("aborts sibling workers on segment failure and rejects unmuxable audio before downloading segments", async () => {
    const segmentCalls: string[] = [];
    const abortedSignals: boolean[] = [];

    const fetchFail = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      segmentCalls.push(url);
      if (url.endsWith("seg-1.ts")) {
        return Promise.resolve(new Response("", { status: 404 }));
      }
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          abortedSignals.push(true);
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        sig?.addEventListener(
          "abort",
          () => {
            abortedSignals.push(true);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });
    vi.stubGlobal("fetch", fetchFail);
    try {
      const segments = Array.from({ length: 12 }, (_, idx) => ({
        uri: `https://video.twimg.com/ext_tw_video/11/vid/seg-${idx}.ts`,
      }));
      await expect(
        downloadStreamTrack(
          {
            id: "hls:fail",
            sourceKind: "hls",
            label: "HLS",
            bandwidth: 1000,
            container: "ts",
            videoSegments: { segments },
          },
          "xtrend-u-1-1.ts",
        ),
      ).rejects.toThrow("requestFailed");
      expect(segmentCalls.length).toBeLessThanOrEqual(4);
      expect(abortedSignals.length).toBeGreaterThanOrEqual(1);
    } finally {
      vi.unstubAllGlobals();
    }

    const unmuxFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("video.m3u8")) {
        return new Response(
          "#EXTM3U\n#EXTINF:2,\nhttps://video.twimg.com/ext_tw_video/12/vid/0.ts\n#EXT-X-ENDLIST",
          { status: 200 },
        );
      }
      if (url.endsWith("audio.m3u8")) {
        return new Response(
          '#EXTM3U\n#EXT-X-MAP:URI="/ext_tw_video/12/aud/init.mp4"\n#EXTINF:2,\nhttps://video.twimg.com/ext_tw_video/12/aud/0.m4s\n#EXT-X-ENDLIST',
          { status: 200 },
        );
      }
      return new Response(new Uint8Array([1, 2]), { status: 200 });
    });
    vi.stubGlobal("fetch", unmuxFetch);
    try {
      await expect(
        downloadStreamTrack(
          {
            id: "hls:unmuxable",
            sourceKind: "hls",
            label: "HLS",
            bandwidth: 1000,
            container: "fmp4",
            videoPlaylistUrl:
              "https://video.twimg.com/ext_tw_video/12/pl/video.m3u8",
            audioPlaylistUrl:
              "https://video.twimg.com/ext_tw_video/12/pl/audio.m3u8",
          },
          "xtrend-u-2-1.mp4",
        ),
      ).rejects.toThrow("unsupportedStreamMux");
      const calledUrls = unmuxFetch.mock.calls.map((c) => String(c[0]));
      expect(
        calledUrls.some((u) => u.endsWith(".ts") || u.endsWith(".m4s")),
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("slices HTTP 200 responses to requested byteRange and rejects short bodies", async () => {
    let capturedBlob: Blob | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    vi.stubGlobal("setTimeout", ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = realSetTimeout(fn, ms, ...args);
      timers.push(id);
      return id;
    }) as typeof setTimeout);
    vi.stubGlobal("document", {
      createElement: () => ({
        click: () => {},
        remove: () => {},
        style: {},
      }),
      body: { appendChild: () => {} },
    });
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      capturedBlob = obj as Blob;
      return "blob:test-stream";
    };
    URL.revokeObjectURL = () => {};

    const fullPayload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(fullPayload, { status: 200 })),
    );

    try {
      await downloadStreamTrack(
        {
          id: "hls:range200",
          sourceKind: "hls",
          label: "HLS",
          bandwidth: 1000,
          container: "ts",
          videoSegments: {
            segments: [
              {
                uri: "https://video.twimg.com/ext_tw_video/13/vid/all.ts",
                byteRange: { start: 2, end: 5 },
              },
            ],
          },
        },
        "xtrend-u-3-1.mp4",
      );
      expect(capturedBlob).not.toBeNull();
      const saved = new Uint8Array(await capturedBlob!.arrayBuffer());
      expect(Array.from(saved)).toEqual([2, 3, 4, 5]);

      await expect(
        downloadStreamTrack(
          {
            id: "hls:range-oob",
            sourceKind: "hls",
            label: "HLS",
            bandwidth: 1000,
            container: "ts",
            videoSegments: {
              segments: [
                {
                  uri: "https://video.twimg.com/ext_tw_video/13/vid/all.ts",
                  byteRange: { start: 5, end: 20 },
                },
              ],
            },
          },
          "xtrend-u-3-1.mp4",
        ),
      ).rejects.toThrow("requestFailed");
    } finally {
      for (const id of timers) clearTimeout(id);
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.unstubAllGlobals();
    }
  });

  it("preserves fragments with intervening emsg/free boxes between moof and mdat", () => {
    const vInit = makeSyntheticInit(1);
    const aInit = makeSyntheticInit(1);
    const rawVideo = makeSyntheticSegment(1, 1, [10, 11, 12]);
    const rawAudio = makeSyntheticSegment(1, 1, [20, 21]);
    const boxes = readTopBoxes(rawVideo);
    const moof = rawVideo.slice(
      boxes[0]!.offset,
      boxes[0]!.offset + boxes[0]!.size,
    );
    const emsg = makeBox("emsg", new Uint8Array([1, 2, 3, 4]));
    const free = makeBox("free", new Uint8Array([0, 0]));
    const mdat = rawVideo.slice(
      boxes[1]!.offset,
      boxes[1]!.offset + boxes[1]!.size,
    );
    const vSegWithIntervening = new Uint8Array(
      moof.length + emsg.length + free.length + mdat.length,
    );
    vSegWithIntervening.set(moof, 0);
    vSegWithIntervening.set(emsg, moof.length);
    vSegWithIntervening.set(free, moof.length + emsg.length);
    vSegWithIntervening.set(mdat, moof.length + emsg.length + free.length);

    const parts = muxFmp4(vInit, [vSegWithIntervening], aInit, [rawAudio]);
    const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of parts) {
      combined.set(part, offset);
      offset += part.length;
    }

    const outBoxes = readTopBoxes(combined);
    expect(outBoxes.map((b) => b.type)).toEqual([
      "ftyp",
      "moov",
      "moof",
      "mdat",
      "moof",
      "mdat",
    ]);
    const vMoof = outBoxes[2]!;
    const vMoofInner = readTopBoxes(
      combined.slice(vMoof.offset + 8, vMoof.offset + vMoof.size),
    );
    const vTraf = vMoofInner.find((b) => b.type === "traf")!;
    const vTrafInner = readTopBoxes(
      combined.slice(
        vMoof.offset + 8 + vTraf.offset + 8,
        vMoof.offset + 8 + vTraf.offset + vTraf.size,
      ),
    );
    const vTrun = vTrafInner.find((b) => b.type === "trun")!;
    const view = new DataView(combined.buffer);
    expect(
      view.getInt32(vMoof.offset + 8 + vTraf.offset + 8 + vTrun.offset + 16),
    ).toBe(vMoof.size + 8);
  });

  it("allows additional read-only X timeline operations in allowedURL while blocking unknown or untrusted URLs", () => {
    for (const op of [
      "Likes",
      "UserHighlightsTweets",
      "CommunityTweetsTimeline",
      "CommunityMediaTimeline",
      "ExplorePage",
      "GenericTimelineById",
      "BookmarkFolderTimeline",
    ]) {
      expect(
        allowedURL(
          `https://x.com/i/api/graphql/hash/${op}?variables={}`,
          "https://x.com",
        ),
      ).toBe(true);
    }
    expect(
      allowedURL("https://x.com/i/api/graphql/hash/UnknownOp", "https://x.com"),
    ).toBe(false);
    expect(
      allowedURL(
        "https://evil.example/i/api/graphql/hash/Likes",
        "https://x.com",
      ),
    ).toBe(false);
  });

  it("parses DASH SegmentList/SegmentURL/mediaRange, r=-1 timelines, and ignores out-of-range XML entities", () => {
    const base = "https://video.twimg.com/ext_tw_video/99/pl/manifest.mpd";
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD mediaPresentationDuration="PT6S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="list&#9999999;" width="640" height="360" bandwidth="800000">
        <SegmentList>
          <Initialization sourceURL="/ext_tw_video/99/vid/init.mp4" range="0-511"/>
          <SegmentURL media="/ext_tw_video/99/vid/seg.m4s" mediaRange="512-1023"/>
          <SegmentURL media="/ext_tw_video/99/vid/seg.m4s" mediaRange="1024-2047"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" initialization="/ext_tw_video/99/aud/init.mp4" media="/ext_tw_video/99/aud/seg-$Number$.m4s">
        <SegmentTimeline>
          <S t="0" d="2000" r="-1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="aac" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseDashMpd(mpd, base);
    const vid = parsed.tracks.find((t) => t.mediaType === "video")!;
    const aud = parsed.tracks.find((t) => t.mediaType === "audio")!;
    expect(vid.id).toBe("list");
    expect(vid.init).toEqual({
      uri: "https://video.twimg.com/ext_tw_video/99/vid/init.mp4",
      byteRange: { start: 0, end: 511 },
    });
    expect(vid.segments).toEqual([
      {
        uri: "https://video.twimg.com/ext_tw_video/99/vid/seg.m4s",
        byteRange: { start: 512, end: 1023 },
      },
      {
        uri: "https://video.twimg.com/ext_tw_video/99/vid/seg.m4s",
        byteRange: { start: 1024, end: 2047 },
      },
    ]);
    expect(aud.segments.map((s) => s.uri)).toEqual([
      "https://video.twimg.com/ext_tw_video/99/aud/seg-1.m4s",
      "https://video.twimg.com/ext_tw_video/99/aud/seg-2.m4s",
      "https://video.twimg.com/ext_tw_video/99/aud/seg-3.m4s",
    ]);
  });
});
