import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Bookmark, Download, Upload, Pencil, Trash2 } from "lucide-react";
import type { Settings, Tweet } from "../core/types";
import {
  DEFAULT_SAVED_LIMIT,
  MAX_SAVED_LIMIT,
  MIN_SAVED_LIMIT,
  readingPresets,
  readSavedPosts,
  SAVED_EXPORT_MAX_BYTES,
  validSavedLimit,
  type LibraryPort,
  type ReadingQuery,
  type SavedPost,
} from "../core/research";
import {
  filterReason,
  BUILTIN_RULES,
  ruleLabel,
  validateRule,
} from "../core/filtering";
import type { Workspace } from "../content/model";
import { researchT } from "./research-i18n";
import { translator } from "./i18n";
import { downloadText } from "./files";
import { Dialog, External, useWorkspace } from "./shared";

export function ReadingSearch({
  language,
  query,
  change,
}: {
  language: Settings["language"];
  query: ReadingQuery;
  change(value: ReadingQuery): void;
}) {
  const t = researchT(language),
    id = useId();
  return (
    <details className="xt-reading-search">
      <summary>{t("search")}</summary>
      <div className="xt-research-fields">
        {(["text", "author", "since"] as const).map((key) => (
          <label key={key} htmlFor={`${id}-${key}`}>
            {t(key === "text" ? "search" : key)}
            <input
              id={`${id}-${key}`}
              aria-label={t(key === "text" ? "search" : key)}
              type={key === "since" ? "date" : "search"}
              maxLength={200}
              value={query[key]}
              onChange={(e) => change({ ...query, [key]: e.target.value })}
            />
          </label>
        ))}
        <button
          className="xt-text-button"
          onClick={() => change({ text: "", author: "", since: "" })}
        >
          {t("clear")}
        </button>
        <small>{t("loaded")}</small>
      </div>
    </details>
  );
}
export function ReadingPresets({
  settings,
  update,
}: {
  settings: Settings;
  update(patch: Partial<Settings>): Promise<void>;
}) {
  const t = researchT(settings.language),
    [error, setError] = useState(false);
  return (
    <details className="xt-reading-presets">
      <summary>{t("presets")}</summary>
      <p className="xt-field-note">{t("presetHelp")}</p>
      <div className="xt-hub-action-row">
        {(Object.keys(readingPresets) as (keyof typeof readingPresets)[]).map(
          (key) => (
            <button
              className="xt-secondary"
              key={key}
              onClick={() => {
                setError(false);
                void update(readingPresets[key]).catch(() => setError(true));
              }}
            >
              {t(key)}
            </button>
          ),
        )}
      </div>
      {error && <p role="alert">{t("error")}</p>}
    </details>
  );
}
type CategoryFilter =
  | { kind: "all" }
  | { kind: "tag"; value: string }
  | { kind: "untagged" };
export function SavedPosts({
  library,
  language,
  savedLimit = DEFAULT_SAVED_LIMIT,
  onUpdateLimit,
  tweet,
  preferIncoming,
  defaultTags,
  onDirtyChange,
}: {
  library: LibraryPort;
  language: Settings["language"];
  savedLimit?: number;
  onUpdateLimit?: (limit: number) => Promise<void>;
  tweet?: Tweet;
  preferIncoming?: boolean;
  defaultTags?: string[];
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = researchT(language),
    common = translator(language),
    id = useId();
  const [entries, setEntries] = useState<SavedPost[]>([]),
    [current, setCurrent] = useState<SavedPost | null>(null),
    [tags, setTags] = useState(""),
    [baseline, setBaseline] = useState(""),
    [ready, setReady] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<
      | ""
      | "error"
      | "libraryFull"
      | "invalidLibrary"
      | "finishEdit"
      | "tagsInvalid"
    >(""),
    [message, setMessage] = useState(false),
    [query, setQuery] = useState(""),
    [category, setCategory] = useState<CategoryFilter>({ kind: "all" }),
    [editingLimit, setEditingLimit] = useState(false),
    [limitDraft, setLimitDraft] = useState(String(savedLimit)),
    [limitError, setLimitError] = useState(false),
    [savingLimit, setSavingLimit] = useState(false),
    [removing, setRemoving] = useState<string | null>(null),
    [discard, setDiscard] = useState(false),
    [imported, setImported] = useState<SavedPost[] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null),
    tagInput = useRef<HTMLInputElement>(null),
    limitInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!editingLimit) setLimitDraft(String(savedLimit));
  }, [savedLimit, editingLimit]);
  useEffect(() => {
    if (editingLimit) limitInput.current?.focus();
  }, [editingLimit]);
  const parsedTags = [
    ...new Set(
      tags
        .split(/[,，]/)
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
  const dirty =
    !!current && JSON.stringify([current.note, parsedTags]) !== baseline;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  const beginEdit = (entry: SavedPost | null) => {
    setCurrent(entry);
    setTags(entry?.tags.join(", ") ?? "");
    setBaseline(JSON.stringify([entry?.note ?? "", entry?.tags ?? []]));
    setDiscard(false);
    setError("");
    setMessage(false);
  };
  useEffect(() => {
    let active = true,
      revision = 0,
      initialized = false;
    const load = async () => {
      const request = ++revision;
      try {
        const data = await library.list();
        if (!active || request !== revision) return;
        setEntries(data);
        setReady(true);
        if (!initialized && tweet) {
          const existing = data.find((e) => e.tweet.id === tweet.id);
          beginEdit(
            existing
              ? preferIncoming
                ? { ...existing, tweet }
                : existing
              : {
                  tweet,
                  tags: defaultTags ?? [],
                  note: "",
                  savedAt: Date.now(),
                },
          );
        }
        initialized = true;
      } catch {
        if (active) setError("error");
      }
    };
    void load();
    const stop = library.watch?.(() => void load());
    return () => {
      active = false;
      stop?.();
    };
  }, [library, tweet?.id]);
  useEffect(() => {
    if (current) tagInput.current?.focus();
  }, [current?.tweet.id]);
  const run = async (
    work: () => Promise<void>,
    closeEditor = false,
    notify = true,
  ) => {
    if (busy) return false;
    setBusy(true);
    setError("");
    setMessage(false);
    try {
      await work();
      setEntries(await library.list());
      if (closeEditor) beginEdit(null);
      if (notify) setMessage(true);
      return true;
    } catch (e) {
      setError(
        e instanceof Error && e.message === "libraryFull"
          ? "libraryFull"
          : e instanceof Error && e.message === "invalidLibrary"
            ? "invalidLibrary"
            : "error",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };
  const edit = (entry: SavedPost) => {
    if (dirty && current?.tweet.id !== entry.tweet.id) {
      setError("finishEdit");
      return;
    }
    if (current?.tweet.id !== entry.tweet.id) beginEdit(entry);
    else tagInput.current?.focus();
  };
  const queryText = query.trim().toLocaleLowerCase();
  const filtered = entries
    .filter(
      (e) =>
        (category.kind === "all" ||
          (category.kind === "untagged"
            ? e.tags.length === 0
            : e.tags.includes(category.value))) &&
        `${e.tweet.text} ${e.tweet.author.name} ${e.tweet.author.handle} ${e.tags.join(" ")} ${e.note}`
          .toLocaleLowerCase()
          .includes(queryText),
    )
    .sort((a, b) => b.savedAt - a.savedAt);
  const tagCounts = new Map<string, number>();
  let untaggedCount = 0;
  for (const entry of entries) {
    if (!entry.tags.length) untaggedCount++;
    for (const value of entry.tags)
      tagCounts.set(value, (tagCounts.get(value) ?? 0) + 1);
  }
  const tagOptions = [
    ...new Set([
      ...tagCounts.keys(),
      ...(category.kind === "tag" ? [category.value] : []),
    ]),
  ].sort((a, b) => a.localeCompare(b, language));
  const overLimit = entries.length > savedLimit;
  return (
    <div className="xt-reading-tools xt-saved-posts">
      <div className="xt-library-meta">
        <div className="xt-library-meta-left">
          <strong>
            {t("savedCount")} {entries.length} / {savedLimit}
          </strong>
          {overLimit && (
            <span className="xt-library-over">{t("overLimit")}</span>
          )}
          {onUpdateLimit && (
            <button
              type="button"
              className="xt-text-button xt-library-limit-toggle"
              aria-expanded={editingLimit}
              aria-controls={`${id}-limit-form`}
              onClick={() => {
                setEditingLimit((v) => !v);
                setLimitDraft(String(savedLimit));
                setLimitError(false);
              }}
            >
              {t("editLimit")}
            </button>
          )}
        </div>
        <span>
          {t("shownCount")} {filtered.length}
        </span>
      </div>
      {overLimit && (
        <p className="xt-library-over-note" role="status">
          {t("overLimitHelp")}
        </p>
      )}
      {editingLimit && onUpdateLimit && (
        <form
          id={`${id}-limit-form`}
          className="xt-library-limit-form"
          noValidate
          onSubmit={async (e) => {
            e.preventDefault();
            const text = limitDraft.trim();
            const parsed = text === "" ? null : validSavedLimit(Number(text));
            if (parsed === null) {
              setLimitError(true);
              limitInput.current?.focus();
              return;
            }
            if (savingLimit) return;
            setSavingLimit(true);
            setLimitError(false);
            setError("");
            setMessage(false);
            try {
              await onUpdateLimit(parsed);
              setEditingLimit(false);
              setMessage(true);
            } catch {
              setError("error");
            } finally {
              setSavingLimit(false);
            }
          }}
        >
          <label htmlFor={`${id}-limit`}>{t("limitLabel")}</label>
          <div className="xt-library-limit-row">
            <input
              ref={limitInput}
              id={`${id}-limit`}
              name="saved-limit"
              type="number"
              inputMode="numeric"
              min={MIN_SAVED_LIMIT}
              max={MAX_SAVED_LIMIT}
              step={1}
              value={limitDraft}
              aria-invalid={limitError || undefined}
              aria-describedby={limitError ? `${id}-limit-error` : undefined}
              onChange={(e) => {
                setLimitDraft(e.target.value);
                if (limitError) setLimitError(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setEditingLimit(false);
                  setLimitError(false);
                }
              }}
            />
            <button type="submit" className="xt-primary" disabled={savingLimit}>
              {t("save")}
            </button>
            <button
              type="button"
              className="xt-secondary"
              disabled={savingLimit}
              onClick={() => {
                setEditingLimit(false);
                setLimitError(false);
              }}
            >
              {common("cancel")}
            </button>
          </div>
          {limitError && (
            <p id={`${id}-limit-error`} className="xt-error" role="alert">
              {t("limitInvalid")}
            </p>
          )}
        </form>
      )}
      <search className="xt-library-toolbar">
        <label htmlFor={`${id}-search`}>
          {t("searchLibrary")}
          <input
            id={`${id}-search`}
            type="search"
            name="saved-search"
            value={query}
            placeholder={t("searchLibraryHint")}
            maxLength={200}
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div
          className="xt-library-categories"
          role="group"
          aria-label={t("filterTag")}
        >
          <button
            type="button"
            aria-pressed={category.kind === "all"}
            onClick={() => setCategory({ kind: "all" })}
          >
            <span>{t("allSaved")}</span>
            <span className="xt-pill-count">{entries.length}</span>
          </button>
          {tagOptions.map((value) => {
            const active = category.kind === "tag" && category.value === value;
            return (
              <button
                type="button"
                key={value}
                aria-pressed={active}
                onClick={() =>
                  setCategory(active ? { kind: "all" } : { kind: "tag", value })
                }
              >
                <span>{value}</span>
                <span className="xt-pill-count">
                  {tagCounts.get(value) ?? 0}
                </span>
              </button>
            );
          })}
          {(untaggedCount > 0 || category.kind === "untagged") && (
            <button
              type="button"
              aria-pressed={category.kind === "untagged"}
              onClick={() =>
                setCategory(
                  category.kind === "untagged"
                    ? { kind: "all" }
                    : { kind: "untagged" },
                )
              }
            >
              <span>{t("untagged")}</span>
              <span className="xt-pill-count">{untaggedCount}</span>
            </button>
          )}
        </div>
      </search>
      <div className="xt-library-actions">
        <button
          type="button"
          className="xt-secondary"
          disabled={!entries.length || busy}
          onClick={() =>
            downloadText(
              "xtrend-saved-posts.json",
              JSON.stringify(
                { format: "xtrend-saved-posts", version: 1, entries },
                null,
                2,
              ),
            )
          }
        >
          <Download size={14} aria-hidden="true" />
          {t("exportLibrary")}
        </button>
        {library.restore && (
          <>
            <button
              type="button"
              className="xt-secondary"
              disabled={!ready || busy}
              onClick={() => {
                if (dirty) {
                  setError("finishEdit");
                  return;
                }
                fileInput.current?.click();
              }}
            >
              <Upload size={14} aria-hidden="true" />
              {t("importLibrary")}
            </button>
            <input
              ref={fileInput}
              type="file"
              accept=".json,application/json"
              className="xt-visually-hidden"
              tabIndex={-1}
              aria-label={t("importLibrary")}
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                setError("");
                setMessage(false);
                setImported(null);
                try {
                  if (file.size > SAVED_EXPORT_MAX_BYTES || dirty)
                    throw new Error("invalidLibrary");
                  setImported(readSavedPosts(await file.text()));
                } catch {
                  setError("invalidLibrary");
                }
              }}
            />
          </>
        )}
        {(query || category.kind !== "all") && (
          <button
            type="button"
            className="xt-text-button"
            onClick={() => {
              setQuery("");
              setCategory({ kind: "all" });
            }}
          >
            {t("clear")}
          </button>
        )}
      </div>
      {message && (
        <p className="xt-status" role="status">
          {t("saved")}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="xt-error" role="alert">
          {t(error)}
        </p>
      )}
      {imported && (
        <section
          className="xt-library-confirm"
          role="group"
          aria-label={t("importLibrary")}
        >
          <p>{t("importHelp")}</p>
          <strong>
            {
              imported.filter(
                (e) => !entries.some((saved) => saved.tweet.id === e.tweet.id),
              ).length
            }{" "}
            / {imported.length}
          </strong>
          <div className="xt-library-actions">
            <button
              type="button"
              className="xt-primary"
              disabled={busy}
              onClick={async () => {
                if (dirty) {
                  setError("finishEdit");
                  return;
                }
                if (await run(() => library.restore!(imported)))
                  setImported(null);
              }}
            >
              {t("confirmImport")}
            </button>
            <button
              type="button"
              className="xt-secondary"
              disabled={busy}
              onClick={() => setImported(null)}
            >
              {common("cancel")}
            </button>
          </div>
        </section>
      )}
      {current && (
        <form
          className="xt-library-editor"
          data-dirty={dirty || undefined}
          aria-label={
            entries.some((e) => e.tweet.id === current.tweet.id)
              ? t("editTitle")
              : t("newTitle")
          }
          onSubmit={(e) => {
            e.preventDefault();
            if (
              parsedTags.length > 10 ||
              parsedTags.some((value) => value.length > 30)
            ) {
              setError("tagsInvalid");
              tagInput.current?.focus();
              return;
            }
            void run(
              () => library.save({ ...current, tags: parsedTags }),
              true,
            );
          }}
        >
          <div className="xt-saved-entry-head">
            <div>
              <h3>
                {entries.some((e) => e.tweet.id === current.tweet.id)
                  ? t("editTitle")
                  : t("newTitle")}
              </h3>
              <strong>{current.tweet.author.name}</strong>
              <span>@{current.tweet.author.handle}</span>
            </div>
            <External href={current.tweet.url}>
              {common("openOriginal")}
            </External>
          </div>
          <p className="xt-saved-excerpt">{current.tweet.text.slice(0, 200)}</p>
          {current.tweet.text.length > 200 && (
            <details className="xt-saved-full">
              <summary>{t("fullText")}</summary>
              <p>{current.tweet.text}</p>
            </details>
          )}
          <label htmlFor={`${id}-tags`}>
            {t("tags")}
            <input
              ref={tagInput}
              id={`${id}-tags`}
              aria-label={t("tags")}
              name="tags"
              maxLength={400}
              value={tags}
              aria-describedby={error ? `${id}-error` : undefined}
              onChange={(e) => {
                setTags(e.target.value);
                setDiscard(false);
                setError("");
              }}
            />
          </label>
          <label htmlFor={`${id}-note`}>
            {t("note")}
            <textarea
              id={`${id}-note`}
              aria-label={t("note")}
              name="note"
              maxLength={2000}
              rows={3}
              value={current.note}
              onChange={(e) => {
                setCurrent({ ...current, note: e.target.value });
                setDiscard(false);
                setError("");
              }}
            />
            <small>{current.note.length} / 2000</small>
          </label>
          {discard && (
            <div
              className="xt-library-confirm"
              role="group"
              aria-label={t("discardEdit")}
            >
              <p>{t("discardEdit")}</p>
              <div className="xt-library-actions">
                <button
                  type="button"
                  className="xt-secondary"
                  onClick={() => setDiscard(false)}
                >
                  {t("keepEditing")}
                </button>
                <button
                  type="button"
                  className="xt-text-button"
                  onClick={() => beginEdit(null)}
                >
                  {t("discard")}
                </button>
              </div>
            </div>
          )}
          <div className="xt-library-editor-actions">
            <button
              className="xt-primary"
              type="submit"
              disabled={busy || !ready}
            >
              {t("save")}
            </button>
            <button
              type="button"
              className="xt-secondary"
              disabled={busy}
              onClick={() => (dirty ? setDiscard(true) : beginEdit(null))}
            >
              {common("cancel")}
            </button>
          </div>
        </form>
      )}
      <ul className="xt-saved-list">
        {filtered.map((entry) => (
          <li key={entry.tweet.id} data-saved-id={entry.tweet.id}>
            <div className="xt-saved-entry-head">
              <div>
                <strong>{entry.tweet.author.name}</strong>
                <span>@{entry.tweet.author.handle}</span>
                <time dateTime={new Date(entry.savedAt).toISOString()}>
                  {t("savedAt")}{" "}
                  {new Date(entry.savedAt).toLocaleString(language)}
                </time>
              </div>
              <External href={entry.tweet.url}>
                {common("openOriginal")}
              </External>
            </div>
            <p className="xt-saved-excerpt">{entry.tweet.text.slice(0, 280)}</p>
            {entry.tweet.text.length > 280 && (
              <details className="xt-saved-full">
                <summary>{t("fullText")}</summary>
                <p>{entry.tweet.text}</p>
              </details>
            )}
            {!!entry.tags.length && (
              <div className="xt-saved-tags">
                {entry.tags.map((value) => {
                  const active =
                    category.kind === "tag" && category.value === value;
                  return (
                    <button
                      type="button"
                      key={value}
                      aria-pressed={active}
                      onClick={() =>
                        setCategory(
                          active ? { kind: "all" } : { kind: "tag", value },
                        )
                      }
                    >
                      {value}
                    </button>
                  );
                })}
              </div>
            )}
            {entry.note && <p className="xt-saved-note">{entry.note}</p>}
            {removing === entry.tweet.id ? (
              <div
                className="xt-library-confirm"
                role="group"
                aria-label={t("removeConfirm")}
              >
                <p>{t("removeConfirm")}</p>
                <div className="xt-library-actions">
                  <button
                    type="button"
                    className="xt-secondary"
                    disabled={busy}
                    onClick={() => setRemoving(null)}
                  >
                    {common("cancel")}
                  </button>
                  <button
                    type="button"
                    className="xt-primary"
                    disabled={busy}
                    onClick={async () => {
                      if (
                        await run(
                          () => library.remove(entry.tweet.id),
                          current?.tweet.id === entry.tweet.id,
                          false,
                        )
                      )
                        setRemoving(null);
                    }}
                  >
                    {t("confirmRemove")}
                  </button>
                </div>
              </div>
            ) : (
              <div className="xt-library-actions">
                <button
                  type="button"
                  className="xt-secondary"
                  disabled={busy}
                  onClick={() => edit(entry)}
                >
                  <Pencil size={14} aria-hidden="true" />
                  {t("editSaved")}
                </button>
                <button
                  type="button"
                  className="xt-text-button"
                  disabled={busy}
                  onClick={() => setRemoving(entry.tweet.id)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {t("remove")}
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {ready && !filtered.length && (
        <div className="xt-library-empty">
          <Bookmark size={28} />
          <strong>{entries.length ? t("empty") : t("libraryEmpty")}</strong>
          {!entries.length && <p>{t("libraryEmptyHelp")}</p>}
        </div>
      )}
      {!ready && <p role="status">{common("loading")}</p>}
      <details className="xt-library-help">
        <summary>{common("local")}</summary>
        <p>{t("libraryHelp")}</p>
      </details>
    </div>
  );
}
export function SavedDialog({
  model,
  tweet,
  preferIncoming,
  defaultTags,
}: {
  model: Workspace;
  tweet?: Tweet;
  preferIncoming?: boolean;
  defaultTags?: string[];
}) {
  const editor = useRef<HTMLDivElement>(null),
    [closing, setClosing] = useState(false),
    [dirty, setDirty] = useState(false);
  const state = useWorkspace(model),
    language = state.settings.language,
    t = researchT(language);
  const onDirtyChange = useCallback((next: boolean) => {
    setDirty(next);
    if (!next) setClosing(false);
  }, []);
  const resume = () => {
    setClosing(false);
    editor.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
  };
  return (
    <Dialog
      model={model}
      title={t("library")}
      className="xt-saved-dialog"
      onRequestClose={() => {
        if (closing) resume();
        else if (dirty) setClosing(true);
        else model.open(null);
      }}
    >
      {closing && (
        <section
          className="xt-library-confirm xt-library-close-confirm"
          role="alert"
          aria-label={t("discardEdit")}
        >
          <p>{t("discardEdit")}</p>
          <div className="xt-library-actions">
            <button
              type="button"
              autoFocus
              className="xt-secondary"
              onClick={resume}
            >
              {t("keepEditing")}
            </button>
            <button
              type="button"
              className="xt-primary"
              onClick={() => model.open(null)}
            >
              {t("discard")}
            </button>
          </div>
        </section>
      )}
      <div className="xt-saved-dialog-body" ref={editor}>
        <SavedPosts
          library={model.library}
          language={language}
          savedLimit={state.settings.savedLimit}
          onUpdateLimit={(savedLimit) => model.update({ savedLimit })}
          tweet={tweet}
          preferIncoming={preferIncoming}
          defaultTags={defaultTags}
          onDirtyChange={onDirtyChange}
        />
      </div>
    </Dialog>
  );
}

export function RulePreview({
  settings,
  label,
  terms,
  match,
  severity,
  editing,
}: {
  settings: Settings;
  label: string;
  terms: string;
  match: "any" | "all";
  severity: 1 | 2 | 3;
  editing: string | null;
}) {
  const t = researchT(settings.language),
    id = useId(),
    [text, setText] = useState(""),
    [handle, setHandle] = useState("");
  const draft = validateRule(
    {
      id: "preview",
      label: label || t("preview"),
      terms: terms.split("\n").filter((v) => v.trim()),
      match,
      severity,
    },
    "custom",
  );
  const filtering = {
    ...settings.filtering,
    enabled: true,
    customRules: [
      ...settings.filtering.customRules.filter((r) => r.id !== editing),
      ...(draft ? [draft] : []),
    ],
  };
  const reason = filterReason(
    { text, author: { name: handle, handle, id: "0" } } as Tweet,
    filtering,
  );
  const rule = [
    ...BUILTIN_RULES,
    ...filtering.importedRules,
    ...filtering.customRules,
  ].find((r) => r.id === reason);
  return (
    <details className="xt-rule-preview">
      <summary>{t("preview")}</summary>
      <p>{t("previewHelp")}</p>
      <label htmlFor={`${id}-handle`}>
        {t("handle")}
        <input
          id={`${id}-handle`}
          aria-label={t("handle")}
          maxLength={50}
          value={handle}
          onChange={(e) => setHandle(e.target.value.replace(/^@/, ""))}
        />
      </label>
      <label htmlFor={`${id}-sample`}>
        {t("sample")}
        <textarea
          id={`${id}-sample`}
          aria-label={t("sample")}
          maxLength={10000}
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      {text && (
        <p role="status">
          {reason ? t("hidden") : t("visible")}
          {reason && ` · ${rule ? ruleLabel(rule, settings.language) : reason}`}
        </p>
      )}
    </details>
  );
}
