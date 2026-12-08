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

function forwardAbort(
  source: AbortSignal | undefined,
  target: AbortController,
): () => void {
  if (!source) return () => {};
  const onAbort = () => target.abort(source.reason);
  if (source.aborted) onAbort();
  else source.addEventListener("abort", onAbort, { once: true });
  return () => source.removeEventListener("abort", onAbort);
}

async function fetchManifestText(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const safeUrl = videoMediaURL(url);
  if (!safeUrl) throw new Error("untrustedStreamAsset");
  const controller = new AbortController();
  const stopUser = forwardAbort(signal, controller);
  const stopTimeout = forwardAbort(
    AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    controller,
  );
  try {
    const response = await fetch(safeUrl, {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("requestFailed");
    const len = Number(response.headers.get("content-length"));
    if (Number.isFinite(len) && len > MAX_MANIFEST_BYTES)
      throw new Error("responseTooLarge");
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > MAX_MANIFEST_BYTES)
      throw new Error("responseTooLarge");
    return new TextDecoder().decode(buf);
  } finally {
    stopUser();
    stopTimeout();
  }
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
  const controller = new AbortController();
  const stopUser = forwardAbort(signal, controller);
  const stopTimeout = forwardAbort(
    AbortSignal.timeout(SEGMENT_TIMEOUT_MS),
    controller,
  );
  try {
    const response = await fetch(safeUrl, {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("requestFailed");
    if (seg.byteRange && response.status !== 206 && response.status !== 200) {
      throw new Error("requestFailed");
    }
    const lenHeader = response.headers.get("content-length");
    const len = lenHeader ? Number(lenHeader) : NaN;
    if (Number.isFinite(len) && len > 0) {
      if (!seg.byteRange && totalBytes.current + len > MAX_MEDIA_BYTES) {
        throw new Error("streamTooLarge");
      }
      if (seg.byteRange && response.status === 200 && len > MAX_MEDIA_BYTES) {
        throw new Error("streamTooLarge");
      }
    }
    let bytes: Uint8Array;
    if (seg.byteRange && response.status === 200) {
      const full = new Uint8Array(await response.arrayBuffer());
      if (seg.byteRange.end >= full.byteLength) {
        throw new Error("requestFailed");
      }
      bytes = full.slice(seg.byteRange.start, seg.byteRange.end + 1);
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    totalBytes.current += bytes.byteLength;
    if (totalBytes.current > MAX_MEDIA_BYTES) {
      throw new Error("streamTooLarge");
    }
    return bytes;
  } finally {
    stopUser();
    stopTimeout();
  }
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
  const structuredTracks: InspectedStreamTrack[] = [];
  const standaloneTracks: InspectedStreamTrack[] = [];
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
            structuredTracks.push({
              id,
              sourceKind: "hls",
              label: v.label,
              bandwidth: v.bandwidth,
              ...(v.width ? { width: v.width } : {}),
              ...(v.height ? { height: v.height } : {}),
              container: "fmp4",
              videoPlaylistUrl: v.uri,
              ...(audioMatch ? { audioPlaylistUrl: audioMatch.uri } : {}),
            });
          }
        } else {
          const id = `hls:${source.url}`;
          if (!seenIds.has(id)) {
            seenIds.add(id);
            standaloneTracks.push({
              id,
              sourceKind: "hls",
              label: `HLS (${parsed.segments.length})`,
              bandwidth: 0,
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
          structuredTracks.push({
            id,
            sourceKind: "dash",
            label: v.label,
            bandwidth: v.bandwidth,
            ...(v.width ? { width: v.width } : {}),
            ...(v.height ? { height: v.height } : {}),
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

  const tracks = structuredTracks.length ? structuredTracks : standaloneTracks;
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
  signal: AbortSignal,
  onError: (error: unknown) => void,
): Promise<Uint8Array[]> {
  const out = new Array<Uint8Array>(list.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(SEGMENT_CONCURRENCY, list.length) },
    async () => {
      while (true) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const index = cursor++;
        if (index >= list.length) break;
        try {
          out[index] = await fetchSegmentBytes(
            list[index]!,
            totalBytes,
            signal,
          );
          onStep();
        } catch (error) {
          onError(error);
          throw error;
        }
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
  const internal = new AbortController();
  const stopForward = forwardAbort(signal, internal);
  const abortRun = (error: unknown) => {
    if (!internal.signal.aborted) internal.abort(error);
  };

  let container = track.container;
  let videoSet = track.videoSegments;
  let audioSet = track.audioSegments;
  let videoParts: Uint8Array[];
  let audioParts: Uint8Array[];
  try {
    if (!videoSet && track.videoPlaylistUrl) {
      const resolved = await resolvePlaylistSegments(
        track.videoPlaylistUrl,
        internal.signal,
      );
      container = resolved.container;
      videoSet = {
        ...(resolved.init ? { init: resolved.init } : {}),
        segments: resolved.segments,
      };
    }
    if (!videoSet?.segments.length) throw new Error("emptyStream");

    const wantsAudio = Boolean(track.audioPlaylistUrl || track.audioSegments);
    if (!audioSet && track.audioPlaylistUrl) {
      const resolved = await resolvePlaylistSegments(
        track.audioPlaylistUrl,
        internal.signal,
      );
      if (resolved.container === "fmp4" && resolved.segments.length) {
        audioSet = {
          ...(resolved.init ? { init: resolved.init } : {}),
          segments: resolved.segments,
        };
      }
    }

    const canMuxAudio =
      container === "fmp4" &&
      Boolean(videoSet.init) &&
      Boolean(audioSet?.init) &&
      Boolean(audioSet?.segments.length);
    if (wantsAudio && !canMuxAudio) {
      throw new Error("unsupportedStreamMux");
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
    [videoParts, audioParts] = await Promise.all([
      downloadAllSegments(
        videoQueue,
        totalBytes,
        step,
        internal.signal,
        abortRun,
      ),
      audioQueue.length
        ? downloadAllSegments(
            audioQueue,
            totalBytes,
            step,
            internal.signal,
            abortRun,
          )
        : Promise.resolve([] as Uint8Array[]),
    ]);
  } finally {
    stopForward();
    internal.abort();
  }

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
  triggerBlobDownload(
    new Blob(parts as unknown as BlobPart[], { type: mime }),
    finalName,
  );
  return finalName;
}
