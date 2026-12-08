import type { Tweet, Language } from "./types";

export const escapeMarkdown = (s: string) =>
  s.replace(/([\\`*_{}\[\]<>])/g, "\\$1");

export function escapeMarkdownBody(text: string): string {
  return escapeMarkdown(text)
    .replace(/^(\s{0,3})([#+\-])(?=\s)/gm, "$1\\$2")
    .replace(/^(\s{0,3}\d+)([.)])(?=\s)/gm, "$1\\$2");
}

export const markdownLabels = {
  en: {
    dateUnavailable: "Date unavailable",
    viewOriginal: "View original",
    incomplete: "Incomplete text: only the visible excerpt was available.",
  },
  zh: {
    dateUnavailable: "日期未知",
    viewOriginal: "查看原文",
    incomplete: "正文不完整：仅取得页面摘录。",
  },
  ja: {
    dateUnavailable: "日時不明",
    viewOriginal: "元のポスト",
    incomplete: "本文が不完全です。表示された抜粋のみ取得しました。",
  },
} as const;

export function formatTweetDate(
  createdAt: number | null,
  language: Language = "en",
): string {
  if (createdAt !== null) {
    const date = new Date(createdAt);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return markdownLabels[language].dateUnavailable;
}

export function toMarkdown(tweet: Tweet, language: Language = "en"): string {
  const labels = markdownLabels[language];
  const date = formatTweetDate(tweet.createdAt, language);
  const body = escapeMarkdownBody(tweet.text);
  return `**${escapeMarkdown(tweet.author.name)} (@${escapeMarkdown(tweet.author.handle)})**\n\n${date}\n\n[${labels.viewOriginal}](${tweet.url})\n\n${body}${tweet.complete ? "" : `\n\n> ${labels.incomplete}`}\n`;
}
