import { BookOpen, Copy, Download, BookmarkPlus, Film } from "lucide-react";
import type { Workspace } from "../content/model";
import { copyText } from "../content/dom";
import { tweetMedia } from "../core/images";
import { threadToMarkdown, threadToSavedTweet } from "../core/thread";
import type { Tweet } from "../core/types";
import { downloadText } from "./files";
import { translator } from "./i18n";
import { Dialog, External, useWorkspace } from "./shared";

export function ThreadReader({
  model,
  tweet,
}: {
  model: Workspace;
  tweet: Tweet;
}) {
  const state = useWorkspace(model);
  const lang = state.settings.language;
  const t = translator(lang);
  const resolved = model.thread(tweet.id);
  const items = resolved.length ? resolved : [model.get(tweet.id) ?? tweet];
  const root = items[0]!;
  const safeHandle = root.author.handle.replace(/[^A-Za-z0-9_]/g, "") || "post";
  const markdown = threadToMarkdown(items, lang);

  const handleCopy = async () => {
    if (await copyText(markdown)) {
      model.notify(t("threadCopied"));
    } else {
      model.open({ type: "copy", text: markdown });
    }
  };

  const handleDownload = () => {
    downloadText(
      `xtrend-thread-${safeHandle}-${root.id}.md`,
      markdown,
      "text/markdown;charset=utf-8",
    );
  };

  const handleSave = () => {
    model.open({
      type: "saved",
      tweet: threadToSavedTweet(items, lang),
      preferIncoming: true,
      defaultTags: [t("threadTag")],
    });
  };

  return (
    <Dialog
      model={model}
      title={t("threadDialog")}
      subtitle={`@${root.author.handle}`}
      className="xt-thread-dialog"
    >
      <div className="xt-thread-body-wrap">
        <div className="xt-thread-head">
          <div className="xt-thread-summary">
            <BookOpen size={15} />
            <span>{t("threadCount").replace("{n}", String(items.length))}</span>
            <External href={root.url}>{t("openOriginal")}</External>
          </div>
          <div className="xt-thread-actions">
            <button className="xt-secondary" onClick={() => void handleCopy()}>
              <Copy size={14} />
              {t("threadCopy")}
            </button>
            <button className="xt-secondary" onClick={handleDownload}>
              <Download size={14} />
              {t("threadDownload")}
            </button>
            <button className="xt-primary" onClick={handleSave}>
              <BookmarkPlus size={14} />
              {t("threadSave")}
            </button>
          </div>
        </div>
        <ol className="xt-thread-list">
          {items.map((item, index) => {
            const nonPhotoMedia = tweetMedia(item).some(
              (m) => m.kind !== "photo",
            );
            return (
              <li className="xt-thread-entry" key={item.id}>
                <div className="xt-thread-entry-meta">
                  <span className="xt-thread-step">
                    {index + 1} / {items.length}
                  </span>
                  {item.createdAt !== null && (
                    <time dateTime={new Date(item.createdAt).toISOString()}>
                      {new Date(item.createdAt).toLocaleString(lang)}
                    </time>
                  )}
                  <External href={item.url}>{t("openOriginal")}</External>
                  {nonPhotoMedia && (
                    <button
                      className="xt-text-button"
                      onClick={() => model.open({ type: "media", tweet: item })}
                    >
                      <Film size={13} />
                      {t("threadMedia")}
                    </button>
                  )}
                </div>
                <p className="xt-thread-text">{item.text}</p>
                {!item.complete && (
                  <p className="xt-field-note">{t("threadIncomplete")}</p>
                )}
                {item.photos.length > 0 && (
                  <div className="xt-thread-photos">
                    {item.photos.map((photo, photoIndex) => (
                      <button
                        key={photo}
                        type="button"
                        className="xt-thread-photo-btn"
                        aria-label={`${t("mediaPhoto")} ${index + 1}-${photoIndex + 1}`}
                        onClick={() =>
                          model.open({
                            type: "image",
                            photos: item.photos,
                            index: photoIndex,
                            tweet: item,
                          })
                        }
                      >
                        <img
                          src={photo}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                        />
                      </button>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        <p className="xt-field-note xt-thread-hint">{t("threadPassiveHint")}</p>
      </div>
    </Dialog>
  );
}
