import { browser } from "wxt/browser";

function settleDownload(
  id: number,
  timeoutMs = 4000,
): Promise<"ok" | "interrupted"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: "ok" | "interrupted") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      browser.downloads.onChanged.removeListener(onChange);
      resolve(outcome);
    };
    const onChange = (delta: { id: number; state?: { current?: string } }) => {
      if (delta.id !== id) return;
      if (delta.state?.current === "complete") finish("ok");
      else if (delta.state?.current === "interrupted") finish("interrupted");
    };
    const timer = setTimeout(() => finish("ok"), timeoutMs);
    browser.downloads.onChanged.addListener(onChange);
    void browser.downloads
      .search({ id })
      .then((items) => {
        const current = items[0];
        if (!current) return;
        if (current.state === "complete") finish("ok");
        else if (current.state === "interrupted") finish("interrupted");
        else if (
          typeof current.bytesReceived === "number" &&
          current.bytesReceived > 0
        )
          finish("ok");
      })
      .catch(() => finish("ok"));
  });
}

export async function downloadMedia(
  urls: string[],
  filename: string,
  timeoutMs = 4000,
): Promise<number> {
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i]!;
    try {
      const id = await browser.downloads.download({
        url,
        filename,
        saveAs: false,
      });
      if (urls.length === 1 || i === urls.length - 1) return id;
      const outcome = await settleDownload(id, timeoutMs);
      if (outcome === "ok") return id;
      await browser.downloads.erase({ id }).catch(() => {});
    } catch {
      if (i === urls.length - 1) throw new Error("requestFailed");
    }
  }
  throw new Error("requestFailed");
}
