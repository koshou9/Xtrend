import { useEffect, useRef, useState } from "react";
import { Download, Film, Image as ImageIcon, RefreshCw } from "lucide-react";
import type { Workspace } from "../content/model";
import type { InspectedStreamTrack } from "../core/streams";
import type { MediaItem, Tweet } from "../core/types";
import {
  downloadCandidates,
  mediaFilename,
  tweetMedia,
  variantLabel,
} from "../core/images";
import { translator } from "./i18n";
import { Dialog, External, useWorkspace } from "./shared";

interface StreamSlot {
  loading: boolean;
  tracks: InspectedStreamTrack[];
  error: string | null;
}

export function MediaDialog({
  model,
  tweet,
}: {
  model: Workspace;
  tweet: Tweet;
}) {
  const state = useWorkspace(model);
  const t = translator(state.settings.language);
  const current = model.get(tweet.id) ?? tweet;
  const items = tweetMedia(current);
  const [selected, setSelected] = useState<Record<number, string>>({});
  const [streamSlots, setStreamSlots] = useState<Record<number, StreamSlot>>(
    {},
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(
    null,
  );
  const abortRef = useRef<AbortController | null>(null);

  const streamSignature = items
    .map((item) => item.streams?.map((s) => s.url).join(",") ?? "")
    .join("|");

  useEffect(() => {
    const inspect = model.actions.inspectStreams;
    if (!inspect) return;
    const controller = new AbortController();
    const pendingIndexes = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => Boolean(item.streams?.length));

    if (!pendingIndexes.length) {
      setStreamSlots({});
      return () => controller.abort();
    }

    setStreamSlots((prev) => {
      const next = { ...prev };
      for (const { index } of pendingIndexes) {
        next[index] = {
          loading: true,
          tracks: prev[index]?.tracks ?? [],
          error: null,
        };
      }
      return next;
    });

    for (const { item, index } of pendingIndexes) {
      void inspect(item.streams!, controller.signal)
        .then((tracks) => {
          if (controller.signal.aborted) return;
          setStreamSlots((prev) => ({
            ...prev,
            [index]: { loading: false, tracks, error: null },
          }));
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          const code = error instanceof Error ? error.message : "";
          setStreamSlots((prev) => ({
            ...prev,
            [index]: {
              loading: false,
              tracks: [],
              error:
                code === "encryptedStream"
                  ? t("streamEncrypted")
                  : t("streamFailed"),
            },
          }));
        });
    }

    return () => controller.abort();
  }, [current.id, streamSignature, reloadNonce]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const kindLabel = (kind: MediaItem["kind"]) =>
    kind === "photo"
      ? t("mediaPhoto")
      : kind === "gif"
        ? t("mediaGif")
        : t("mediaVideo");

  const optionsFor = (item: MediaItem, index: number) => {
    const direct = item.variants.map((variant) => ({
      key: variant.url,
      label: variant.label ?? variantLabel(variant.url, variant.bitrate),
      kind: "direct" as const,
      url: variant.url,
    }));
    const streams = (streamSlots[index]?.tracks ?? []).map((track) => ({
      key: `stream:${track.id}`,
      label: track.label,
      kind: "stream" as const,
      track,
    }));
    return { direct, streams, all: [...direct, ...streams] };
  };

  const downloadable = items
    .map((item, index) => ({ item, index }))
    .filter(({ item, index }) => {
      if (item.kind === "photo" || item.variants.length > 0) return true;
      return (streamSlots[index]?.tracks.length ?? 0) > 0;
    });

  const runDownload = async (
    item: MediaItem,
    index: number,
    posterOnly = false,
  ): Promise<"direct" | "stream" | null> => {
    const opts = optionsFor(item, index);
    const chosenKey =
      posterOnly || item.kind === "photo"
        ? undefined
        : (selected[index] ?? opts.all[0]?.key);

    if (
      !posterOnly &&
      chosenKey?.startsWith("stream:") &&
      model.actions.downloadStream
    ) {
      const target = opts.streams.find((s) => s.key === chosenKey);
      if (!target) return null;
      const controller = new AbortController();
      abortRef.current = controller;
      const base = mediaFilename(
        current,
        index,
        "https://video.twimg.com/stream.mp4",
        item.kind,
        false,
      );
      setProgress({ done: 0, total: 1 });
      try {
        await model.actions.downloadStream(
          target.track,
          base,
          (done, total) => setProgress({ done, total: Math.max(1, total) }),
          controller.signal,
        );
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setProgress(null);
      }
      return "stream";
    }

    if (!model.actions.download) {
      setStatus({ text: t("downloadUnavailable"), error: true });
      return null;
    }
    const directUrl =
      chosenKey && !chosenKey.startsWith("stream:") ? chosenKey : undefined;
    const urls = posterOnly
      ? item.url
        ? [item.url]
        : []
      : downloadCandidates(item, directUrl);
    if (!urls.length) return null;
    const filename = mediaFilename(
      current,
      index,
      urls[0]!,
      item.kind,
      posterOnly,
    );
    await model.actions.download({ urls, filename });
    return "direct";
  };

  const downloadOne = async (
    item: MediaItem,
    index: number,
    posterOnly = false,
  ) => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    try {
      const mode = await runDownload(item, index, posterOnly);
      if (mode) {
        setStatus({
          text: mode === "stream" ? t("streamSaved") : t("downloadStarted"),
          error: false,
        });
      }
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      const code = error instanceof Error ? error.message : "";
      setStatus({
        text: aborted
          ? t("streamCancelled")
          : code === "encryptedStream"
            ? t("streamEncrypted")
            : t("downloadFailed"),
        error: !aborted,
      });
    } finally {
      setBusy(false);
    }
  };

  const downloadAll = async () => {
    if (busy || !downloadable.length) return;
    setBusy(true);
    setStatus(null);
    try {
      let usedStream = false;
      let started = 0;
      for (const { item, index } of downloadable) {
        const mode = await runDownload(item, index);
        if (mode) started++;
        if (mode === "stream") usedStream = true;
      }
      if (started > 0) {
        setStatus({
          text: usedStream ? t("streamSaved") : t("downloadStarted"),
          error: false,
        });
      }
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      setStatus({
        text: aborted ? t("streamCancelled") : t("downloadFailed"),
        error: !aborted,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      model={model}
      title={t("mediaDialog")}
      subtitle={`@${current.author.handle}`}
    >
      <div className="xt-media-dialog">
        <div className="xt-media-head">
          <External href={current.url}>{t("openOriginal")}</External>
          {downloadable.length > 1 && (
            <button
              className="xt-primary"
              disabled={busy}
              onClick={() => void downloadAll()}
            >
              <Download size={14} />
              {t("downloadAll")} ({downloadable.length})
            </button>
          )}
        </div>
        <ul className="xt-media-list">
          {items.map((item, index) => {
            const opts = optionsFor(item, index);
            const activeKey = selected[index] ?? opts.all[0]?.key ?? "";
            const slot = streamSlots[index];
            const canDownload = item.kind === "photo" || opts.all.length > 0;
            const hasStreams = Boolean(item.streams?.length);
            return (
              <li className="xt-media-item" key={`${item.kind}-${index}`}>
                <div className="xt-media-thumb">
                  {item.url ? (
                    <img
                      src={item.url}
                      alt=""
                      loading="lazy"
                      referrerPolicy="no-referrer"
                    />
                  ) : item.kind === "photo" ? (
                    <ImageIcon size={20} />
                  ) : (
                    <Film size={20} />
                  )}
                </div>
                <div className="xt-media-info">
                  <div className="xt-media-title">
                    <strong>
                      {kindLabel(item.kind)} #{index + 1}
                    </strong>
                    {opts.all.length === 1 && (
                      <span className="xt-media-meta">
                        {opts.all[0]!.label}
                      </span>
                    )}
                  </div>
                  {opts.all.length > 1 && (
                    <label className="xt-media-quality">
                      <span>{t("qualityLabel")}</span>
                      <select
                        aria-label={`${kindLabel(item.kind)} #${index + 1} ${t("qualityLabel")}`}
                        value={activeKey}
                        disabled={busy}
                        onChange={(e) =>
                          setSelected((prev) => ({
                            ...prev,
                            [index]: e.target.value,
                          }))
                        }
                      >
                        {opts.all.map((opt) => (
                          <option key={opt.key} value={opt.key}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {hasStreams && slot?.loading && (
                    <p className="xt-field-note">{t("streamInspecting")}</p>
                  )}
                  {hasStreams && slot?.error && !opts.all.length && (
                    <p className="xt-field-note">{slot.error}</p>
                  )}
                  {!hasStreams && !canDownload && (
                    <p className="xt-field-note">{t("videoPending")}</p>
                  )}
                </div>
                <div className="xt-media-actions">
                  {hasStreams && slot?.error && !busy && (
                    <button
                      className="xt-secondary"
                      onClick={() => setReloadNonce((n) => n + 1)}
                    >
                      <RefreshCw size={14} />
                      {t("streamRetry")}
                    </button>
                  )}
                  {canDownload ? (
                    <button
                      className="xt-secondary"
                      disabled={busy}
                      onClick={() => void downloadOne(item, index)}
                    >
                      <Download size={14} />
                      {t("download")}
                    </button>
                  ) : (
                    item.url && (
                      <button
                        className="xt-secondary"
                        disabled={busy}
                        onClick={() => void downloadOne(item, index, true)}
                      >
                        <Download size={14} />
                        {t("downloadPoster")}
                      </button>
                    )
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {progress && (
          <div className="xt-media-progress" role="status">
            <div className="xt-media-progress-row">
              <span>
                {t("streamDownloading")} ({progress.done}/{progress.total})
              </span>
              <button
                className="xt-secondary"
                onClick={() => abortRef.current?.abort()}
              >
                {t("cancel")}
              </button>
            </div>
            <progress max={progress.total} value={progress.done} />
          </div>
        )}
        {status && (
          <p
            className={status.error ? "xt-error" : "xt-status"}
            role={status.error ? "alert" : "status"}
          >
            {status.text}
          </p>
        )}
      </div>
    </Dialog>
  );
}
