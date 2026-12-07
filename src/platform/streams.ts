import { videoMediaURL } from "../core/images";
import {
  muxFmp4,
  parseDashMpd,
  parseHlsPlaylist,
  type DashTrack,
  type InspectedStreamTrack,
  type MediaSegment,
} from "../core/streams";
import type { StreamSource } from "../core/types";

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_BYTES = 512 * 1024 * 1024;
const SEGMENT_CONCURRENCY = 4;
const MANIFEST_TIMEOUT_MS = 20_000;
const SEGMENT_TIMEOUT_MS = 45_000;

function requestSignal(
  userSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return userSignal ? AbortSignal.any([userSignal, timeout]) : timeout;
}

async function fetchManifestText(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const safeUrl = videoMediaURL(url);
  if (!safeUrl) throw new Error("untrustedStreamAsset");
  const response = await fetch(safeUrl, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: requestSignal(signal, MANIFEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("requestFailed");
  const len = Number(response.headers.get("content-length"));
  if (Number.isFinite(len) && len > MAX_MANIFEST_BYTES)
    throw new Error("responseTooLarge");
  const buf = new Uint8Array(await response.arrayBuffer());
  if (buf.byteLength > MAX_MANIFEST_BYTES) throw new Error("responseTooLarge");
  return new TextDecoder().decode(buf);
}

async function fetchSegmentBytes(
  seg: MediaSegment,
  totalBytes: { current: number },
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const safeUrl = videoMediaURL(seg.uri);
  if (!safeUrl) throw new Error("untrustedStreamAsset");
  const headers: Record<string, string> = {};
  if (seg.byteRange) {
    headers.Range = `bytes=${seg.byteRange.start}-${seg.byteRange.end}`;
  }
  const response = await fetch(safeUrl, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    headers,
    signal: requestSignal(signal, SEGMENT_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("requestFailed");
  const bytes = new Uint8Array(await response.arrayBuffer());
  totalBytes.current += bytes.byteLength;
  if (totalBytes.current > MAX_MEDIA_BYTES) {
    throw new Error("streamTooLarge");
  }
  return bytes;
}

function findMatchingDashAudio(tracks: DashTrack[]): DashTrack | undefined {
  const audioTracks = tracks.filter((t) => t.mediaType === "audio");
  if (!audioTracks.length) return;
  audioTracks.sort((a, b) => b.bandwidth - a.bandwidth);
  return audioTracks[0];
}

export async function inspectStreams(
  sources: StreamSource[],
  signal?: AbortSignal,
): Promise<InspectedStreamTrack[]> {
  const tracks: InspectedStreamTrack[] = [];
  const seenIds = new Set<string>();

  for (const source of sources) {
    if (signal?.aborted) break;
    try {
      const text = await fetchManifestText(source.url, signal);
      if (source.kind === "hls") {
        const parsed = parseHlsPlaylist(text, source.url);
        if (parsed.kind === "master") {
          for (let i = 0; i < parsed.variants.length; i++) {
            const v = parsed.variants[i]!;
            const audioMatch = v.audioGroupId
              ? (parsed.audio.find(
                  (a) => a.groupId === v.audioGroupId && a.isDefault,
                ) ?? parsed.audio.find((a) => a.groupId === v.audioGroupId))
              : undefined;
            const id = `hls:${v.uri}:${audioMatch?.uri ?? ""}`;
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            const hasCodecAudio = Boolean(
              v.codecs?.toLowerCase().includes("mp4a"),
            );
            tracks.push({
              id,
              sourceKind: "hls",
              label: v.label,
              bandwidth: v.bandwidth,
              ...(v.width ? { width: v.width } : {}),
              ...(v.height ? { height: v.height } : {}),
              hasAudio: Boolean(audioMatch) || hasCodecAudio,
              container: "fmp4",
              videoPlaylistUrl: v.uri,
              ...(audioMatch ? { audioPlaylistUrl: audioMatch.uri } : {}),
            });
          }
        } else {
          const id = `hls:${source.url}`;
          if (!seenIds.has(id)) {
            seenIds.add(id);
            tracks.push({
              id,
              sourceKind: "hls",
              label: `HLS (${parsed.segments.length})`,
              bandwidth: 0,
              hasAudio: true,
              container: parsed.container,
              videoSegments: {
                ...(parsed.init ? { init: parsed.init } : {}),
                segments: parsed.segments,
              },
            });
          }
        }
      } else {
        const parsed = parseDashMpd(text, source.url);
        const audioTrack = findMatchingDashAudio(parsed.tracks);
        const videoTracks = parsed.tracks
          .filter((t) => t.mediaType === "video")
          .sort(
            (a, b) =>
              (b.width ?? 0) * (b.height ?? 0) -
                (a.width ?? 0) * (a.height ?? 0) || b.bandwidth - a.bandwidth,
          );
        for (const v of videoTracks) {
          const id = `dash:${source.url}:${v.id}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const hasCodecAudio = Boolean(
            v.codecs?.toLowerCase().includes("mp4a"),
          );
          tracks.push({
            id,
            sourceKind: "dash",
            label: v.label,
            bandwidth: v.bandwidth,
            ...(v.width ? { width: v.width } : {}),
            ...(v.height ? { height: v.height } : {}),
            hasAudio: Boolean(audioTrack) || hasCodecAudio,
            container: "fmp4",
            videoSegments: {
              ...(v.init ? { init: v.init } : {}),
              segments: v.segments,
            },
            ...(audioTrack
              ? {
                  audioSegments: {
                    ...(audioTrack.init ? { init: audioTrack.init } : {}),
                    segments: audioTrack.segments,
                  },
                }
              : {}),
          });
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "AbortError" || error.message === "encryptedStream")
      ) {
        throw error;
      }
      // Continue trying remaining manifest sources if one source fails or expires.
    }
  }

  tracks.sort(
    (a, b) =>
      (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0) ||
      b.bandwidth - a.bandwidth,
  );
  if (!tracks.length) throw new Error("emptyStream");
  return tracks;
}

async function resolvePlaylistSegments(
  playlistUrl: string,
  signal?: AbortSignal,
): Promise<{
  container: "fmp4" | "ts";
  init?: MediaSegment;
  segments: MediaSegment[];
}> {
  const text = await fetchManifestText(playlistUrl, signal);
  const parsed = parseHlsPlaylist(text, playlistUrl);
  if (parsed.kind !== "media") throw new Error("unrecognizedStream");
  return {
    container: parsed.container,
    ...(parsed.init ? { init: parsed.init } : {}),
    segments: parsed.segments,
  };
}

async function downloadAllSegments(
  list: MediaSegment[],
  totalBytes: { current: number },
  onStep: () => void,
  signal?: AbortSignal,
): Promise<Uint8Array[]> {
  const out = new Array<Uint8Array>(list.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(SEGMENT_CONCURRENCY, list.length) },
    async () => {
      while (true) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const index = cursor++;
        if (index >= list.length) break;
        out[index] = await fetchSegmentBytes(list[index]!, totalBytes, signal);
        onStep();
      }
    },
  );
  await Promise.all(workers);
  return out;
}

export function triggerBlobDownload(blob: Blob, filename: string) {
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 2000);
}

export async function downloadStreamTrack(
  track: InspectedStreamTrack,
  filenameBase: string,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  let container = track.container;
  let videoSet = track.videoSegments;
  if (!videoSet && track.videoPlaylistUrl) {
    const resolved = await resolvePlaylistSegments(
      track.videoPlaylistUrl,
      signal,
    );
    container = resolved.container;
    videoSet = {
      ...(resolved.init ? { init: resolved.init } : {}),
      segments: resolved.segments,
    };
  }
  if (!videoSet?.segments.length) throw new Error("emptyStream");

  let audioSet = track.audioSegments;
  if (!audioSet && track.audioPlaylistUrl) {
    const resolved = await resolvePlaylistSegments(
      track.audioPlaylistUrl,
      signal,
    );
    if (resolved.container === "fmp4" && resolved.segments.length) {
      audioSet = {
        ...(resolved.init ? { init: resolved.init } : {}),
        segments: resolved.segments,
      };
    }
  }

  const videoQueue: MediaSegment[] = [
    ...(videoSet.init ? [videoSet.init] : []),
    ...videoSet.segments,
  ];
  const audioQueue: MediaSegment[] = audioSet
    ? [...(audioSet.init ? [audioSet.init] : []), ...audioSet.segments]
    : [];

  const totalCount = videoQueue.length + audioQueue.length;
  let doneCount = 0;
  onProgress?.(0, totalCount);
  const step = () => {
    doneCount++;
    onProgress?.(doneCount, totalCount);
  };

  const totalBytes = { current: 0 };
  const [videoParts, audioParts] = await Promise.all([
    downloadAllSegments(videoQueue, totalBytes, step, signal),
    audioQueue.length
      ? downloadAllSegments(audioQueue, totalBytes, step, signal)
      : Promise.resolve([] as Uint8Array[]),
  ]);

  let parts: Uint8Array[];
  let ext: "mp4" | "ts";
  let mime: string;

  if (container === "ts") {
    parts = videoParts;
    ext = "ts";
    mime = "video/mp2t";
  } else {
    const vInit = videoSet.init ? videoParts[0] : undefined;
    const vSegs = videoSet.init ? videoParts.slice(1) : videoParts;
    if (vInit && audioSet?.init && audioParts.length > 1) {
      parts = muxFmp4(vInit, vSegs, audioParts[0], audioParts.slice(1));
    } else if (vInit) {
      parts = muxFmp4(vInit, vSegs);
    } else {
      parts = videoParts;
    }
    ext = "mp4";
    mime = "video/mp4";
  }

  const normalizedBase = filenameBase.replace(
    /\.(?:mp4|ts|jpg|jpeg|png|webp)$/i,
    "",
  );
  const finalName = `${normalizedBase}.${ext}`;
  const blobParts: BlobPart[] = parts.map(
    (part) =>
      part.buffer.slice(
        part.byteOffset,
        part.byteOffset + part.byteLength,
      ) as ArrayBuffer,
  );
  triggerBlobDownload(new Blob(blobParts, { type: mime }), finalName);
  return finalName;
}
