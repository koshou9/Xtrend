import { videoMediaURL } from "./images";

export interface HlsMediaRendition {
  type: "AUDIO";
  groupId: string;
  name: string;
  language?: string;
  uri: string;
  isDefault: boolean;
}

export interface HlsVariant {
  uri: string;
  bandwidth: number;
  width?: number;
  height?: number;
  codecs?: string;
  audioGroupId?: string;
  label: string;
}

export interface HlsMasterPlaylist {
  kind: "master";
  variants: HlsVariant[];
  audio: HlsMediaRendition[];
}

export interface MediaSegment {
  uri: string;
  duration?: number;
  byteRange?: { start: number; end: number };
}

export interface HlsMediaPlaylist {
  kind: "media";
  container: "fmp4" | "ts";
  init?: MediaSegment;
  segments: MediaSegment[];
  targetDuration?: number;
  endList: boolean;
}

export type ParsedHls = HlsMasterPlaylist | HlsMediaPlaylist;

export interface DashTrack {
  id: string;
  mediaType: "video" | "audio";
  bandwidth: number;
  width?: number;
  height?: number;
  codecs?: string;
  mimeType: string;
  init?: MediaSegment;
  segments: MediaSegment[];
  label: string;
}

export interface ParsedDash {
  tracks: DashTrack[];
  durationSeconds?: number;
}

export interface InspectedStreamTrack {
  id: string;
  sourceKind: "hls" | "dash";
  label: string;
  bandwidth: number;
  width?: number;
  height?: number;
  container: "fmp4" | "ts";
  videoPlaylistUrl?: string;
  audioPlaylistUrl?: string;
  videoSegments?: { init?: MediaSegment; segments: MediaSegment[] };
  audioSegments?: { init?: MediaSegment; segments: MediaSegment[] };
}

const MAX_SEGMENTS = 10000;

export function resolveTrustedStreamURL(
  raw: string,
  baseUrl: string,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2000) return null;
  try {
    return videoMediaURL(new URL(trimmed, baseUrl).href) ?? null;
  } catch {
    return null;
  }
}

export function formatTrackLabel(
  width: number | undefined,
  height: number | undefined,
  bandwidth: number,
  tag: "HLS" | "DASH",
): string {
  const res = width && height ? `${width}×${height}` : "";
  const mbps =
    bandwidth > 0 ? `${(bandwidth / 1_000_000).toFixed(1)} Mbps` : "";
  const parts = [res, mbps, tag].filter(Boolean);
  return parts.length ? parts.join(" · ") : tag;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([A-Z0-9-]+)=("(?:\\.|[^"])*"|[^,]*)/g;
  for (const match of raw.matchAll(pattern)) {
    const key = match[1]!;
    const value = match[2] ?? "";
    attrs[key] =
      value.startsWith('"') && value.endsWith('"')
        ? value.slice(1, -1)
        : value.trim();
  }
  return attrs;
}

function parseByteRange(
  raw: string,
  previousEnd: number,
): { start: number; end: number } | undefined {
  const match = raw.trim().match(/^(\d+)(?:@(\d+))?$/);
  if (!match) return;
  const length = Number(match[1]);
  if (!Number.isSafeInteger(length) || length <= 0) return;
  const start =
    match[2] !== undefined ? Number(match[2]) : Math.max(0, previousEnd + 1);
  if (!Number.isSafeInteger(start) || start < 0) return;
  return { start, end: start + length - 1 };
}

export function parseHlsPlaylist(text: string, baseUrl: string): ParsedHls {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length || !lines[0]!.startsWith("#EXTM3U"))
    throw new Error("unrecognizedStream");

  const hasVariant = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF:"));
  if (hasVariant) {
    const audio: HlsMediaRendition[] = [];
    const variants: HlsVariant[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.startsWith("#EXT-X-MEDIA:")) {
        const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
        if (attrs.TYPE === "AUDIO" && attrs.URI && attrs["GROUP-ID"]) {
          const uri = resolveTrustedStreamURL(attrs.URI, baseUrl);
          if (uri) {
            audio.push({
              type: "AUDIO",
              groupId: attrs["GROUP-ID"],
              name: attrs.NAME || attrs.LANGUAGE || "Audio",
              language: attrs.LANGUAGE,
              uri,
              isDefault: attrs.DEFAULT === "YES" || attrs.AUTOSELECT === "YES",
            });
          }
        }
        continue;
      }
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const attrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
        let nextUri = "";
        for (let j = i + 1; j < lines.length; j++) {
          if (!lines[j]!.startsWith("#")) {
            nextUri = lines[j]!;
            i = j;
            break;
          }
        }
        const uri = nextUri ? resolveTrustedStreamURL(nextUri, baseUrl) : null;
        if (!uri) continue;
        const bandwidth = Number(attrs["AVERAGE-BANDWIDTH"] || attrs.BANDWIDTH);
        const bw = Number.isFinite(bandwidth) && bandwidth >= 0 ? bandwidth : 0;
        const resMatch = attrs.RESOLUTION?.match(/^(\d+)x(\d+)$/i);
        const width = resMatch ? Number(resMatch[1]) : undefined;
        const height = resMatch ? Number(resMatch[2]) : undefined;
        variants.push({
          uri,
          bandwidth: bw,
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          ...(attrs.CODECS ? { codecs: attrs.CODECS } : {}),
          ...(attrs.AUDIO ? { audioGroupId: attrs.AUDIO } : {}),
          label: formatTrackLabel(width, height, bw, "HLS"),
        });
      }
    }
    if (!variants.length) throw new Error("unrecognizedStream");
    variants.sort(
      (a, b) =>
        (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0) ||
        b.bandwidth - a.bandwidth,
    );
    return { kind: "master", variants, audio };
  }

  let init: MediaSegment | undefined;
  const segments: MediaSegment[] = [];
  let pendingDuration: number | undefined;
  let pendingByteRange: { start: number; end: number } | undefined;
  let lastRangeEnd = -1;
  let targetDuration: number | undefined;
  let endList = false;

  for (const line of lines) {
    if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-KEY:".length));
      if (attrs.METHOD && attrs.METHOD !== "NONE")
        throw new Error("encryptedStream");
      continue;
    }
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      const val = Number(line.slice("#EXT-X-TARGETDURATION:".length));
      if (Number.isFinite(val)) targetDuration = val;
      continue;
    }
    if (line.startsWith("#EXT-X-ENDLIST")) {
      endList = true;
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MAP:".length));
      if (attrs.URI) {
        const uri = resolveTrustedStreamURL(attrs.URI, baseUrl);
        if (!uri) throw new Error("untrustedStreamAsset");
        const byteRange = attrs.BYTERANGE
          ? parseByteRange(attrs.BYTERANGE, -1)
          : undefined;
        init = { uri, ...(byteRange ? { byteRange } : {}) };
      }
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const val = parseFloat(line.slice("#EXTINF:".length));
      if (Number.isFinite(val)) pendingDuration = val;
      continue;
    }
    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingByteRange = parseByteRange(
        line.slice("#EXT-X-BYTERANGE:".length),
        lastRangeEnd,
      );
      if (pendingByteRange) lastRangeEnd = pendingByteRange.end;
      continue;
    }
    if (line.startsWith("#")) continue;

    const uri = resolveTrustedStreamURL(line, baseUrl);
    if (!uri) throw new Error("untrustedStreamAsset");
    segments.push({
      uri,
      ...(pendingDuration !== undefined ? { duration: pendingDuration } : {}),
      ...(pendingByteRange ? { byteRange: pendingByteRange } : {}),
    });
    pendingDuration = undefined;
    pendingByteRange = undefined;
    if (segments.length >= MAX_SEGMENTS) break;
  }

  if (!segments.length) throw new Error("emptyStream");
  const isFmp4 =
    Boolean(init) ||
    segments.some((s) => /\.m(?:4s|p4)(?:[?#]|$)/i.test(s.uri));
  return {
    kind: "media",
    container: isFmp4 ? "fmp4" : "ts",
    ...(init ? { init } : {}),
    segments,
    ...(targetDuration !== undefined ? { targetDuration } : {}),
    endList,
  };
}

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(#\d+|#x[\da-fA-F]+|amp|lt|gt|quot|apos);/g,
    (_, entity: string) => {
      if (entity === "amp") return "&";
      if (entity === "lt") return "<";
      if (entity === "gt") return ">";
      if (entity === "quot") return '"';
      if (entity === "apos") return "'";
      const code = entity.startsWith("#x")
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    },
  );
}

function parseXml(xml: string): XmlNode | null {
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  let i = 0;

  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) break;
    if (lt > i && stack.length) {
      stack[stack.length - 1]!.text += decodeXmlEntities(xml.slice(i, lt));
    }
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end === -1) break;
      if (stack.length) stack[stack.length - 1]!.text += xml.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt) || xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      i = end === -1 ? xml.length : end + 1;
      continue;
    }
    const gt = xml.indexOf(">", lt + 1);
    if (gt === -1) break;
    const rawTag = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim().split(":").at(-1) ?? "";
      while (stack.length) {
        const popped = stack.pop()!;
        if (popped.tag === closeName) break;
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = body.search(/[\s/]/);
    const fullName = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const tag = fullName.split(":").at(-1) ?? fullName;
    const attrText = spaceIdx === -1 ? "" : body.slice(spaceIdx);
    const attrs: Record<string, string> = {};
    for (const m of attrText.matchAll(
      /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
    )) {
      const attrName = m[1]!.split(":").at(-1) ?? m[1]!;
      attrs[attrName] = decodeXmlEntities(m[2] ?? m[3] ?? "");
    }
    const node: XmlNode = { tag, attrs, children: [], text: "" };
    if (stack.length) stack[stack.length - 1]!.children.push(node);
    else if (!root) root = node;
    if (!selfClosing) stack.push(node);
  }
  return root;
}

function childNodes(node: XmlNode | undefined, tag: string): XmlNode[] {
  return node ? node.children.filter((c) => c.tag === tag) : [];
}

function firstChild(
  node: XmlNode | undefined,
  tag: string,
): XmlNode | undefined {
  return node?.children.find((c) => c.tag === tag);
}

export function parseIsoDuration(raw?: string): number | undefined {
  if (!raw) return;
  const match = raw.match(
    /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i,
  );
  if (!match) return;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const total = days * 86400 + hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

function resolveBase(node: XmlNode | undefined, parentBase: string): string {
  const baseText = firstChild(node, "BaseURL")?.text.trim();
  if (!baseText) return parentBase;
  const resolved = resolveTrustedStreamURL(baseText, parentBase);
  if (!resolved) throw new Error("untrustedStreamAsset");
  return resolved;
}

function formatDashTemplate(
  template: string,
  vars: { id: string; bandwidth: number; number?: number; time?: number },
): string {
  return template.replace(
    /\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$/g,
    (_, name: string, pad?: string) => {
      let val = "";
      if (name === "RepresentationID") val = vars.id;
      else if (name === "Bandwidth") val = String(vars.bandwidth);
      else if (name === "Number")
        val = vars.number !== undefined ? String(vars.number) : "";
      else if (name === "Time")
        val = vars.time !== undefined ? String(vars.time) : "";
      if (pad && /^\d+$/.test(val)) return val.padStart(Number(pad), "0");
      return val;
    },
  );
}

function parseByteRangeString(
  raw?: string,
): { start: number; end: number } | undefined {
  if (!raw) return;
  const m = raw.trim().match(/^(\d+)-(\d+)$/);
  if (!m) return;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start)
    return;
  return { start, end };
}

function mergeSegmentTemplates(
  ...nodes: (XmlNode | undefined)[]
): { attrs: Record<string, string>; timeline?: XmlNode } | null {
  const attrs: Record<string, string> = {};
  let timeline: XmlNode | undefined;
  let found = false;
  for (const node of nodes) {
    const tpl = firstChild(node, "SegmentTemplate");
    if (!tpl) continue;
    found = true;
    Object.assign(attrs, tpl.attrs);
    const tl = firstChild(tpl, "SegmentTimeline");
    if (tl) timeline = tl;
  }
  return found ? { attrs, timeline } : null;
}

export function parseDashMpd(xml: string, baseUrl: string): ParsedDash {
  const root = parseXml(xml);
  if (!root || root.tag !== "MPD") throw new Error("unrecognizedStream");

  const mpdDuration = parseIsoDuration(root.attrs.mediaPresentationDuration);
  const mpdBase = resolveBase(root, baseUrl);
  const periods = childNodes(root, "Period");
  const period = periods[0];
  if (!period) throw new Error("unrecognizedStream");
  let sawEncrypted =
    root.children.some((c) => c.tag === "ContentProtection") ||
    Boolean(firstChild(period, "ContentProtection"));
  const periodDuration = parseIsoDuration(period.attrs.duration) ?? mpdDuration;
  const periodBase = resolveBase(period, mpdBase);

  const tracks: DashTrack[] = [];

  for (const adapt of childNodes(period, "AdaptationSet")) {
    if (firstChild(adapt, "ContentProtection")) {
      sawEncrypted = true;
      continue;
    }
    const adaptBase = resolveBase(adapt, periodBase);
    const adaptMime = adapt.attrs.mimeType ?? "";
    const adaptType = adapt.attrs.contentType ?? "";

    for (const rep of childNodes(adapt, "Representation")) {
      if (firstChild(rep, "ContentProtection")) {
        sawEncrypted = true;
        continue;
      }
      const mimeType = rep.attrs.mimeType ?? adaptMime;
      const isAudio =
        adaptType === "audio" || mimeType.toLowerCase().startsWith("audio/");
      const isVideo =
        adaptType === "video" ||
        mimeType.toLowerCase().startsWith("video/") ||
        Boolean(rep.attrs.width || adapt.attrs.width);
      if (!isAudio && !isVideo) continue;

      const mediaType: "video" | "audio" = isAudio ? "audio" : "video";
      const repBase = resolveBase(rep, adaptBase);
      const id = rep.attrs.id ?? `${mediaType}-${tracks.length + 1}`;
      const bandwidth = Number(rep.attrs.bandwidth) || 0;
      const width = Number(rep.attrs.width || adapt.attrs.width) || undefined;
      const height =
        Number(rep.attrs.height || adapt.attrs.height) || undefined;
      const codecs = rep.attrs.codecs || adapt.attrs.codecs;

      let init: MediaSegment | undefined;
      const segments: MediaSegment[] = [];

      const tpl = mergeSegmentTemplates(period, adapt, rep);
      const segList =
        firstChild(rep, "SegmentList") ?? firstChild(adapt, "SegmentList");
      const repBaseNode = firstChild(rep, "BaseURL");

      if (tpl) {
        const timescale = Number(tpl.attrs.timescale) || 1;
        const rawStart =
          tpl.attrs.startNumber !== undefined
            ? Number(tpl.attrs.startNumber)
            : 1;
        const startNumber =
          Number.isInteger(rawStart) && rawStart >= 0 ? rawStart : 1;
        if (tpl.attrs.initialization) {
          const initPath = formatDashTemplate(tpl.attrs.initialization, {
            id,
            bandwidth,
          });
          const initUri = resolveTrustedStreamURL(initPath, repBase);
          if (!initUri) throw new Error("untrustedStreamAsset");
          init = { uri: initUri };
        }
        const mediaTpl = tpl.attrs.media;
        if (!mediaTpl) continue;
        if (tpl.timeline) {
          let currentTime = 0;
          let number = startNumber;
          for (const sNode of childNodes(tpl.timeline, "S")) {
            if (sNode.attrs.t !== undefined) {
              const tVal = Number(sNode.attrs.t);
              if (Number.isFinite(tVal)) currentTime = tVal;
            }
            const dVal = Number(sNode.attrs.d);
            if (!Number.isFinite(dVal) || dVal <= 0) continue;
            let repeat = Number(sNode.attrs.r ?? 0);
            if (repeat < 0 && periodDuration) {
              repeat = Math.max(
                0,
                Math.ceil((periodDuration * timescale - currentTime) / dVal) -
                  1,
              );
            }
            const count = Math.min(
              Math.max(0, repeat) + 1,
              MAX_SEGMENTS - segments.length,
            );
            for (let k = 0; k < count; k++) {
              const path = formatDashTemplate(mediaTpl, {
                id,
                bandwidth,
                number,
                time: currentTime,
              });
              const segUri = resolveTrustedStreamURL(path, repBase);
              if (!segUri) throw new Error("untrustedStreamAsset");
              segments.push({
                uri: segUri,
                duration: dVal / timescale,
              });
              currentTime += dVal;
              number++;
              if (segments.length >= MAX_SEGMENTS) break;
            }
            if (segments.length >= MAX_SEGMENTS) break;
          }
        } else if (tpl.attrs.duration) {
          const dur = Number(tpl.attrs.duration);
          if (!Number.isFinite(dur) || dur <= 0 || !periodDuration) continue;
          const totalCount = Math.min(
            Math.max(1, Math.ceil((periodDuration * timescale) / dur)),
            MAX_SEGMENTS,
          );
          for (let k = 0; k < totalCount; k++) {
            const number = startNumber + k;
            const path = formatDashTemplate(mediaTpl, {
              id,
              bandwidth,
              number,
              time: k * dur,
            });
            const segUri = resolveTrustedStreamURL(path, repBase);
            if (!segUri) throw new Error("untrustedStreamAsset");
            segments.push({ uri: segUri, duration: dur / timescale });
          }
        }
      } else if (segList) {
        const initNode = firstChild(segList, "Initialization");
        const initSrc = initNode?.attrs.sourceURL;
        if (initSrc) {
          const initUri = resolveTrustedStreamURL(initSrc, repBase);
          if (!initUri) throw new Error("untrustedStreamAsset");
          const byteRange = parseByteRangeString(initNode.attrs.range);
          init = { uri: initUri, ...(byteRange ? { byteRange } : {}) };
        }
        for (const segUrl of childNodes(segList, "SegmentURL")) {
          const mediaPath = segUrl.attrs.media;
          if (!mediaPath) continue;
          const segUri = resolveTrustedStreamURL(mediaPath, repBase);
          if (!segUri) throw new Error("untrustedStreamAsset");
          const byteRange = parseByteRangeString(segUrl.attrs.mediaRange);
          segments.push({ uri: segUri, ...(byteRange ? { byteRange } : {}) });
          if (segments.length >= MAX_SEGMENTS) break;
        }
      } else if (repBaseNode?.text.trim() || repBase !== adaptBase) {
        const trusted = resolveTrustedStreamURL(repBase, baseUrl);
        if (!trusted) throw new Error("untrustedStreamAsset");
        segments.push({ uri: trusted });
      }

      if (!segments.length) continue;
      tracks.push({
        id,
        mediaType,
        bandwidth,
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(codecs ? { codecs } : {}),
        mimeType,
        ...(init ? { init } : {}),
        segments,
        label: formatTrackLabel(width, height, bandwidth, "DASH"),
      });
    }
  }

  if (!tracks.length)
    throw new Error(sawEncrypted ? "encryptedStream" : "emptyStream");
  return {
    tracks,
    ...(periodDuration ? { durationSeconds: periodDuration } : {}),
  };
}

// --- Zero-dependency ISO BMFF (fMP4) container merger ---

interface BoxHeader {
  start: number;
  size: number;
  headerSize: number;
  type: string;
  end: number;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function writeU32(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function boxTypeAt(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function readBoxes(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
): BoxHeader[] {
  const boxes: BoxHeader[] = [];
  let cursor = start;
  while (cursor + 8 <= end) {
    let size = readU32(bytes, cursor);
    const type = boxTypeAt(bytes, cursor + 4);
    let headerSize = 8;
    if (size === 1) {
      if (cursor + 16 > end) break;
      const high = readU32(bytes, cursor + 8);
      const low = readU32(bytes, cursor + 12);
      size = high * 0x1_0000_0000 + low;
      headerSize = 16;
    } else if (size === 0) {
      size = end - cursor;
    }
    if (size < headerSize || cursor + size > end) break;
    boxes.push({ start: cursor, size, headerSize, type, end: cursor + size });
    cursor += size;
  }
  return boxes;
}

function makeBox(type: string, children: Uint8Array[]): Uint8Array {
  const bodySize = children.reduce((sum, item) => sum + item.length, 0);
  const out = new Uint8Array(8 + bodySize);
  writeU32(out, 0, out.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let pos = 8;
  for (const child of children) {
    out.set(child, pos);
    pos += child.length;
  }
  return out;
}

function makeTrex(trackId: number): Uint8Array {
  const out = new Uint8Array(32);
  writeU32(out, 0, 32);
  out.set([0x74, 0x72, 0x65, 0x78], 4); // "trex"
  writeU32(out, 12, trackId);
  writeU32(out, 16, 1); // default_sample_description_index
  return out;
}

function setTrackIdInTrak(trak: Uint8Array, newTrackId: number): Uint8Array {
  const copy = trak.slice();
  const top = readBoxes(copy, 8, copy.length);
  for (const box of top) {
    if (box.type === "tkhd") {
      const version = copy[box.start + box.headerSize]!;
      const idOffset = box.start + box.headerSize + (version === 1 ? 20 : 12);
      if (idOffset + 4 <= box.end) writeU32(copy, idOffset, newTrackId);
    }
  }
  return copy;
}

function setTrackIdInTrex(trex: Uint8Array, newTrackId: number): Uint8Array {
  const copy = trex.slice();
  if (copy.length >= 16) writeU32(copy, 12, newTrackId);
  return copy;
}

function buildCombinedMoov(
  videoMoov: Uint8Array,
  audioMoov: Uint8Array,
): Uint8Array {
  const videoChildren = readBoxes(videoMoov, 8, videoMoov.length);
  const audioChildren = readBoxes(audioMoov, 8, audioMoov.length);

  const videoTrak = videoChildren.find((b) => b.type === "trak");
  const audioTrak = audioChildren.find((b) => b.type === "trak");
  if (!videoTrak || !audioTrak) throw new Error("invalidInitSegment");

  const videoMvex = videoChildren.find((b) => b.type === "mvex");
  const audioMvex = audioChildren.find((b) => b.type === "mvex");

  const outChildren: Uint8Array[] = [];
  for (const box of videoChildren) {
    if (box.type === "mvhd") {
      const mvhd = videoMoov.slice(box.start, box.end);
      if (mvhd.length >= 16) writeU32(mvhd, mvhd.length - 4, 3);
      outChildren.push(mvhd);
    } else if (box.type !== "trak" && box.type !== "mvex") {
      outChildren.push(videoMoov.slice(box.start, box.end));
    }
  }

  outChildren.push(
    setTrackIdInTrak(videoMoov.slice(videoTrak.start, videoTrak.end), 1),
  );
  outChildren.push(
    setTrackIdInTrak(audioMoov.slice(audioTrak.start, audioTrak.end), 2),
  );

  const mvexChildren: Uint8Array[] = [];
  const videoMvexBoxes = videoMvex
    ? readBoxes(
        videoMoov,
        videoMvex.start + videoMvex.headerSize,
        videoMvex.end,
      )
    : [];
  let videoTrex: BoxHeader | undefined;
  for (const sub of videoMvexBoxes) {
    if (sub.type === "trex") {
      if (!videoTrex) videoTrex = sub;
    } else {
      mvexChildren.push(videoMoov.slice(sub.start, sub.end));
    }
  }
  const audioTrex = audioMvex
    ? readBoxes(
        audioMoov,
        audioMvex.start + audioMvex.headerSize,
        audioMvex.end,
      ).find((b) => b.type === "trex")
    : undefined;

  mvexChildren.push(
    videoTrex
      ? setTrackIdInTrex(videoMoov.slice(videoTrex.start, videoTrex.end), 1)
      : makeTrex(1),
  );
  mvexChildren.push(
    audioTrex
      ? setTrackIdInTrex(audioMoov.slice(audioTrex.start, audioTrex.end), 2)
      : makeTrex(2),
  );
  outChildren.push(makeBox("mvex", mvexChildren));

  return makeBox("moov", outChildren);
}

function patchMoofAndMdat(
  segment: Uint8Array,
  trackId: number,
  sequenceNumber: { current: number },
  outputOffset: { current: number },
): Uint8Array[] {
  const boxes = readBoxes(segment);
  const out: Uint8Array[] = [];
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]!;
    if (box.type !== "moof") continue;
    let mdatBox: BoxHeader | undefined;
    for (let j = i + 1; j < boxes.length; j++) {
      const candidate = boxes[j]!;
      if (candidate.type === "moof") break;
      if (candidate.type === "mdat") {
        mdatBox = candidate;
        i = j;
        break;
      }
    }
    if (!mdatBox) continue;

    const moof = segment.slice(box.start, box.end);
    const mdat = segment.subarray(mdatBox.start, mdatBox.end);
    const moofOffset = outputOffset.current;

    for (const child of readBoxes(moof, box.headerSize, moof.length)) {
      if (child.type === "mfhd" && child.size >= 16) {
        writeU32(
          moof,
          child.start + child.headerSize + 4,
          sequenceNumber.current++,
        );
        continue;
      }
      if (child.type !== "traf") continue;
      let firstTrunOrigOffset: number | null = null;
      const newBaseOffset = moof.length + mdatBox.headerSize;
      for (const sub of readBoxes(
        moof,
        child.start + child.headerSize,
        child.end,
      )) {
        if (sub.type === "tfhd" && sub.size >= 16) {
          const verFlags = readU32(moof, sub.start + sub.headerSize);
          const flags = verFlags & 0x00ffffff;
          writeU32(moof, sub.start + sub.headerSize + 4, trackId);
          // Point explicit base-data-offset to current moof, or ensure default-base-is-moof.
          if ((flags & 0x000001) !== 0 && sub.size >= 24) {
            const hi = Math.floor(moofOffset / 0x1_0000_0000);
            const lo = moofOffset >>> 0;
            writeU32(moof, sub.start + sub.headerSize + 8, hi);
            writeU32(moof, sub.start + sub.headerSize + 12, lo);
          } else if ((flags & 0x020000) === 0) {
            writeU32(moof, sub.start + sub.headerSize, verFlags | 0x020000);
          }
          continue;
        }
        if (sub.type === "trun" && sub.size >= 16) {
          const flags = readU32(moof, sub.start + sub.headerSize) & 0x00ffffff;
          if ((flags & 0x000001) !== 0 && sub.size >= 20) {
            const dataOffsetPos = sub.start + sub.headerSize + 8;
            const orig = readU32(moof, dataOffsetPos) | 0;
            if (firstTrunOrigOffset === null) firstTrunOrigOffset = orig;
            const patched = newBaseOffset + (orig - firstTrunOrigOffset);
            writeU32(moof, dataOffsetPos, patched | 0);
          }
        }
      }
    }

    outputOffset.current += moof.length + mdat.length;
    out.push(moof, mdat);
  }
  return out;
}

export function muxFmp4(
  videoInit: Uint8Array,
  videoSegments: Uint8Array[],
  audioInit?: Uint8Array,
  audioSegments?: Uint8Array[],
): Uint8Array[] {
  if (!audioInit || !audioSegments?.length) {
    return [videoInit, ...videoSegments];
  }

  const vBoxes = readBoxes(videoInit);
  const aBoxes = readBoxes(audioInit);
  const vFtyp = vBoxes.find((b) => b.type === "ftyp");
  const vMoov = vBoxes.find((b) => b.type === "moov");
  const aMoov = aBoxes.find((b) => b.type === "moov");
  if (!vMoov || !aMoov) {
    throw new Error("invalidInitSegment");
  }

  const parts: Uint8Array[] = [];
  if (vFtyp) parts.push(videoInit.slice(vFtyp.start, vFtyp.end));
  parts.push(
    buildCombinedMoov(
      videoInit.slice(vMoov.start, vMoov.end),
      audioInit.slice(aMoov.start, aMoov.end),
    ),
  );

  const outputOffset = {
    current: parts.reduce((sum, p) => sum + p.length, 0),
  };
  const sequenceNumber = { current: 1 };
  const total = Math.max(videoSegments.length, audioSegments.length);

  for (let i = 0; i < total; i++) {
    if (i < videoSegments.length) {
      parts.push(
        ...patchMoofAndMdat(videoSegments[i]!, 1, sequenceNumber, outputOffset),
      );
    }
    if (i < audioSegments.length) {
      parts.push(
        ...patchMoofAndMdat(audioSegments[i]!, 2, sequenceNumber, outputOffset),
      );
    }
  }
  return parts;
}
