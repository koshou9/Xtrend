import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import sharp from "sharp";

function makeBox(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function makeFullBox(type, version, flags, body) {
  const payload = new Uint8Array(4 + body.length);
  new DataView(payload.buffer).setUint32(
    0,
    ((version & 0xff) << 24) | (flags & 0xffffff),
  );
  payload.set(body, 4);
  return makeBox(type, payload);
}

function makeInit(trackId) {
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
  const moov = makeBox("moov", Buffer.concat([mvhd, trak, mvex]));
  return Buffer.concat([ftyp, moov]);
}

function makeSeg(trackId, seq, bytes, withEmsg = false) {
  const mfhdBody = new Uint8Array(4);
  new DataView(mfhdBody.buffer).setUint32(0, seq);
  const mfhd = makeFullBox("mfhd", 0, 0, mfhdBody);
  const tfhdBody = new Uint8Array(4);
  new DataView(tfhdBody.buffer).setUint32(0, trackId);
  const tfhd = makeFullBox("tfhd", 0, 0x020000, tfhdBody);
  const trunBody = new Uint8Array(12);
  const v = new DataView(trunBody.buffer);
  v.setUint32(0, 1);
  v.setInt32(4, 999);
  v.setUint32(8, bytes.length);
  const trun = makeFullBox("trun", 0, 0x000201, trunBody);
  const traf = makeBox("traf", Buffer.concat([tfhd, trun]));
  const moof = makeBox("moof", Buffer.concat([mfhd, traf]));
  const mdat = makeBox("mdat", new Uint8Array(bytes));
  if (withEmsg) {
    const emsg = makeBox("emsg", new Uint8Array([1, 2, 3, 4]));
    return Buffer.concat([moof, emsg, mdat]);
  }
  return Buffer.concat([moof, mdat]);
}

function readTopBoxes(buf) {
  const boxes = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const size = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    boxes.push({ type, offset, size });
    offset += size;
  }
  return boxes;
}

export async function runMediaThreadChecks({ check, context }) {
  const photoPng = await sharp({
    create: { width: 400, height: 300, channels: 3, background: "#b74723" },
  })
    .png()
    .toBuffer();

  const hlsMaster = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",DEFAULT=YES,URI="/ext_tw_video/555/pl/mp4a/128000/aud.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=832000,RESOLUTION=540x960,CODECS="avc1.4d401f",AUDIO="aud"',
    "/ext_tw_video/555/pl/avc1/540x960/low.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=2176000,RESOLUTION=1280x720,CODECS="avc1.640020",AUDIO="aud"',
    "/ext_tw_video/555/pl/avc1/1280x720/hd.m3u8",
  ].join("\n");

  const hlsVidHd = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    '#EXT-X-MAP:URI="/ext_tw_video/555/vid/hd-init.mp4"',
    "#EXTINF:2.0,",
    "/ext_tw_video/555/vid/hd-1.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const hlsAud = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    '#EXT-X-MAP:URI="/ext_tw_video/555/aud/init.mp4"',
    "#EXTINF:2.0,",
    "/ext_tw_video/555/aud/seg-1.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const dashMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD mediaPresentationDuration="PT3S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="/ext_tw_video/777/vid/init.mp4" media="/ext_tw_video/777/vid/seg-$Number$.m4s" startNumber="1" duration="3000"/>
      <Representation id="1080p" width="1920" height="1080" bandwidth="3500000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  const liveHls = [
    "#EXTM3U",
    '#EXT-X-MAP:URI="/amplify_video/999888/vid/init.mp4"',
    "#EXTINF:2.0,",
    "/amplify_video/999888/vid/seg-1.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const corsHeaders = {
    "access-control-allow-origin": "https://x.com",
    "access-control-expose-headers": "content-length",
  };

  const makeApiTweet = (
    restId,
    handle,
    name,
    text,
    replyTo = null,
    media = undefined,
    createdOffsetMs = 3_600_000,
  ) => ({
    __typename: "Tweet",
    rest_id: restId,
    core: {
      user_results: {
        result: {
          __typename: "User",
          rest_id: handle === "alice" ? "4001" : "4002",
          legacy: {
            name,
            screen_name: handle,
          },
        },
      },
    },
    views: { count: "5000" },
    legacy: {
      id_str: restId,
      full_text: text,
      created_at: new Date(Date.now() - createdOffsetMs).toUTCString(),
      favorite_count: 10,
      retweet_count: 2,
      reply_count: 1,
      bookmark_count: 1,
      ...(replyTo ? { in_reply_to_status_id_str: replyTo } : {}),
      ...(media ? { extended_entities: { media } } : {}),
    },
  });

  const likesPayload = {
    data: {
      entries: [
        makeApiTweet("555", "tester", "Tester", "HLS video tweet", null, [
          {
            type: "video",
            media_url_https:
              "https://pbs.twimg.com/ext_tw_video_thumb/555/img/p.jpg",
            video_info: {
              variants: [
                {
                  content_type: "application/x-mpegURL",
                  url: "https://video.twimg.com/ext_tw_video/555/pl/master.m3u8",
                },
              ],
            },
          },
        ]),
        makeApiTweet("777", "dashuser", "Dash User", "DASH video tweet", null, [
          {
            type: "video",
            media_url_https:
              "https://pbs.twimg.com/ext_tw_video_thumb/777/img/p.jpg",
            video_info: {
              variants: [
                {
                  content_type: "application/dash+xml",
                  url: "https://video.twimg.com/ext_tw_video/777/pl/manifest.mpd",
                },
              ],
            },
          },
        ]),
        makeApiTweet("888", "liveuser", "Live User", "Live observed HLS tweet"),
      ],
    },
  };

  let detailStage = 1;
  const threadTweetsStage1 = [
    makeApiTweet(
      "9001",
      "alice",
      "Alice",
      "Thread part 1: root problem.",
      null,
      [
        {
          type: "photo",
          media_url_https: "https://pbs.twimg.com/media/thread1.png",
        },
      ],
      4_000_000,
    ),
    makeApiTweet(
      "9002",
      "alice",
      "Alice",
      "Thread part 2: middle details.",
      "9001",
      undefined,
      3_000_000,
    ),
    makeApiTweet(
      "9099",
      "bob",
      "Bob",
      "Bystander reply from Bob.",
      "9001",
      undefined,
      2_500_000,
    ),
    makeApiTweet(
      "9100",
      "alice",
      "Alice",
      "Alice replying to Bob (must stay out of main chain).",
      "9099",
      undefined,
      2_400_000,
    ),
    makeApiTweet(
      "9003",
      "alice",
      "Alice",
      "Thread part 3: conclusion so far.",
      "9002",
      undefined,
      2_000_000,
    ),
  ];
  const threadTweet4 = makeApiTweet(
    "9004",
    "alice",
    "Alice",
    "Thread part 4: loaded on scroll.",
    "9003",
    undefined,
    1_000_000,
  );

  const likesArticleHtml = (id, handle, text, poster) => `
    <article data-testid="tweet">
      <header>
        <div data-testid="User-Name">
          <a href="/${handle}">${handle}</a>
          <a href="/${handle}/status/${id}"><time datetime="2026-12-08T10:00:00.000Z">1h</time></a>
        </div>
      </header>
      <div data-testid="tweetText">${text}</div>
      <div data-testid="videoPlayer"><img src="${poster}" alt=""></div>
      <div role="group">
        <button data-testid="reply" aria-label="1 Reply">1</button>
        <button data-testid="retweet" aria-label="2 Reposts">2</button>
        <button data-testid="like" aria-label="10 Likes">10</button>
      </div>
    </article>
  `;

  const detailArticleHtml = (id, handle, name, text, includePhoto = false) => `
    <article data-testid="tweet">
      <header>
        <div data-testid="User-Name">
          <a href="/${handle}">${name}</a>
          <a href="/${handle}/status/${id}"><time datetime="2026-12-08T10:00:00.000Z">1h</time></a>
        </div>
      </header>
      <div data-testid="tweetText">${text}</div>
      ${
        includePhoto
          ? `<a href="/${handle}/status/${id}/photo/1"><div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/thread1.png" alt="Thread photo"></div></a>`
          : ""
      }
      <div role="group">
        <button data-testid="reply" aria-label="1 Reply">1</button>
        <button data-testid="retweet" aria-label="2 Reposts">2</button>
        <button data-testid="like" aria-label="10 Likes">10</button>
      </div>
    </article>
  `;

  const page = await context.newPage();
  try {
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === "pbs.twimg.com") {
        return route.fulfill({
          status: url.searchParams.get("name") === "4096x4096" ? 404 : 200,
          contentType: "image/png",
          body: photoPng,
        });
      }
      if (url.hostname === "video.twimg.com") {
        const u = url.pathname;
        if (u === "/ext_tw_video/555/pl/master.m3u8")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: hlsMaster,
          });
        if (u === "/ext_tw_video/555/pl/avc1/1280x720/hd.m3u8")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: hlsVidHd,
          });
        if (u === "/ext_tw_video/555/pl/mp4a/128000/aud.m3u8")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: hlsAud,
          });
        if (u === "/ext_tw_video/555/vid/hd-init.mp4")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: makeInit(1),
          });
        if (u === "/ext_tw_video/555/vid/hd-1.m4s")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: makeSeg(1, 1, [11, 22, 33, 44], true),
          });
        if (u === "/ext_tw_video/555/aud/init.mp4")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: makeInit(1),
          });
        if (u === "/ext_tw_video/555/aud/seg-1.m4s")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: makeSeg(1, 1, [55, 66, 77]),
          });
        if (u === "/ext_tw_video/777/pl/manifest.mpd")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: dashMpd,
          });
        if (u === "/ext_tw_video/777/vid/init.mp4")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: makeInit(1),
          });
        if (u === "/ext_tw_video/777/vid/seg-1.m4s")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: makeSeg(1, 1, [99, 88, 77]),
          });
        if (u === "/amplify_video/999888/pl/live.m3u8")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: liveHls,
          });
        if (u === "/amplify_video/999888/vid/init.mp4")
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: makeInit(1),
          });
        if (u === "/amplify_video/999888/vid/seg-1.m4s") {
          await new Promise((r) => setTimeout(r, 400));
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            body: makeSeg(1, 1, [1, 2, 3]),
          });
        }
        return route.fulfill({ status: 404, headers: corsHeaders, body: "" });
      }
      if (url.hostname === "x.com" && url.pathname.includes("/Likes")) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(likesPayload),
        });
      }
      if (url.hostname === "x.com" && url.pathname.includes("/TweetDetail")) {
        const entries =
          detailStage === 1
            ? threadTweetsStage1
            : [...threadTweetsStage1, threadTweet4];
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ data: { timeline: { entries } } }),
        });
      }
      if (url.hostname === "x.com" && url.pathname === "/alice/status/9001") {
        return route.fulfill({
          status: 200,
          contentType: "text/html",
          body: `<!doctype html><html><head><meta charset="utf-8"><title>Alice on X</title></head><body><button data-testid="SideNav_AccountSwitcher_Button">Reader @reader</button><main>${[
            detailArticleHtml(
              "9001",
              "alice",
              "Alice",
              "Thread part 1: root problem.",
              true,
            ),
            detailArticleHtml(
              "9002",
              "alice",
              "Alice",
              "Thread part 2: middle details.",
            ),
            detailArticleHtml(
              "9099",
              "bob",
              "Bob",
              "Bystander reply from Bob.",
            ),
            detailArticleHtml(
              "9003",
              "alice",
              "Alice",
              "Thread part 3: conclusion so far.",
            ),
          ].join("")}</main></body></html>`,
        });
      }
      if (url.hostname === "x.com" && url.pathname === "/reader/likes") {
        return route.fulfill({
          status: 200,
          contentType: "text/html",
          body: `<!doctype html><html><head><meta charset="utf-8"><title>Likes / X</title></head><body><button data-testid="SideNav_AccountSwitcher_Button">Reader @reader</button><main>${[
            likesArticleHtml(
              "555",
              "tester",
              "HLS video tweet",
              "https://pbs.twimg.com/ext_tw_video_thumb/555/img/p.jpg",
            ),
            likesArticleHtml(
              "777",
              "dashuser",
              "DASH video tweet",
              "https://pbs.twimg.com/ext_tw_video_thumb/777/img/p.jpg",
            ),
            likesArticleHtml(
              "888",
              "liveuser",
              "Live observed HLS tweet",
              "https://pbs.twimg.com/amplify_video_thumb/999888/img/p.jpg",
            ),
          ].join("")}</main></body></html>`,
        });
      }
      return route.continue();
    });

    await check(
      "HLS with intervening emsg, DASH streams on Likes timeline, live observation, and abort work",
      async () => {
        await page.goto("https://x.com/reader/likes");
        await page.locator("article").first().waitFor();
        await page.waitForTimeout(250);
        await page.evaluate(async () => {
          await fetch("https://x.com/i/api/graphql/fixture/Likes");
        });
        const workspace = page.locator("#xtrend-workspace");
        await page
          .getByRole("button", { name: "Download media", exact: true })
          .nth(2)
          .waitFor();

        // Thread button must not appear on Likes (non-detail page).
        assert.equal(
          await page
            .getByRole("button", { name: "Read thread", exact: true })
            .count(),
          0,
        );

        await page
          .locator("article", { hasText: "HLS video tweet" })
          .getByRole("button", { name: "Download media", exact: true })
          .click();
        const select = workspace.locator(".xt-media-dialog select");
        await select.waitFor();
        const opts = await select.locator("option").allTextContents();
        assert.ok(
          opts.some((o) => o.includes("1280×720") && o.includes("HLS")),
        );
        const [hlsDl] = await Promise.all([
          page.waitForEvent("download"),
          workspace
            .locator(".xt-media-actions")
            .getByRole("button", { name: "Download", exact: true })
            .click(),
        ]);
        const hlsBoxes = readTopBoxes(readFileSync(await hlsDl.path()));
        assert.equal(
          hlsBoxes.map((b) => b.type).join(","),
          "ftyp,moov,moof,mdat,moof,mdat",
        );
        await workspace
          .getByRole("button", { name: "Close", exact: true })
          .click();

        await page
          .locator("article", { hasText: "DASH video tweet" })
          .getByRole("button", { name: "Download media", exact: true })
          .click();
        await workspace
          .locator(".xt-media-meta", { hasText: "1920×1080" })
          .waitFor();
        const [dashDl] = await Promise.all([
          page.waitForEvent("download"),
          workspace
            .locator(".xt-media-actions")
            .getByRole("button", { name: "Download", exact: true })
            .click(),
        ]);
        const dashBoxes = readTopBoxes(readFileSync(await dashDl.path()));
        assert.ok(dashBoxes.some((b) => b.type === "ftyp"));
        assert.ok(dashBoxes.some((b) => b.type === "moov"));
        await workspace
          .getByRole("button", { name: "Close", exact: true })
          .click();

        await page.evaluate(async () => {
          await fetch(
            "https://video.twimg.com/amplify_video/999888/pl/live.m3u8",
          );
        });
        await page.waitForTimeout(250);
        await page
          .locator("article", { hasText: "Live observed HLS tweet" })
          .getByRole("button", { name: "Download media", exact: true })
          .click();
        await workspace
          .locator(".xt-media-meta", { hasText: "HLS (1)" })
          .waitFor();
        await workspace
          .locator(".xt-media-actions")
          .getByRole("button", { name: "Download", exact: true })
          .click();
        const cancel = workspace.locator(".xt-media-progress button");
        await cancel.waitFor();
        await cancel.click();
        await workspace
          .locator('.xt-media-dialog [role="status"]')
          .filter({ hasText: "cancelled" })
          .waitFor();
        await workspace
          .getByRole("button", { name: "Close", exact: true })
          .click();
      },
    );

    await check(
      "thread reader shows author chain on detail page, updates passively on scroll, and saves merged thread",
      async () => {
        await page.goto("https://x.com/alice/status/9001");
        await page.locator("article").first().waitFor();
        await page.waitForTimeout(250);
        await page.evaluate(async () => {
          await fetch("https://x.com/i/api/graphql/fixture/TweetDetail");
        });

        const workspace = page.locator("#xtrend-workspace");
        await page
          .locator("article", { hasText: "Thread part 1" })
          .getByRole("button", { name: "Read thread", exact: true })
          .click();

        const dialog = workspace.locator(".xt-thread-dialog");
        await dialog.waitFor();
        await dialog.getByText("3 posts loaded", { exact: true }).waitFor();
        assert.equal(await dialog.locator(".xt-thread-entry").count(), 3);
        const bodyText = await dialog.innerText();
        assert.ok(!bodyText.includes("Bystander reply from Bob"));
        assert.ok(!bodyText.includes("Alice replying to Bob"));

        // Simulate passive scroll loading tweet #4 on the underlying page.
        detailStage = 2;
        await page.evaluate(async () => {
          await fetch("https://x.com/i/api/graphql/fixture/TweetDetail");
        });
        await dialog.getByText("4 posts loaded", { exact: true }).waitFor();
        assert.equal(await dialog.locator(".xt-thread-entry").count(), 4);

        // Clicking a thread photo opens ImageReader, and Download Markdown produces a .md file.
        await dialog.locator(".xt-thread-photo-btn").first().click();
        await workspace.locator(".xt-image-reader").waitFor();
        await workspace
          .locator(".xt-image-reader")
          .getByRole("button", { name: "Close", exact: true })
          .click();

        await page
          .locator("article", { hasText: "Thread part 1" })
          .getByRole("button", { name: "Read thread", exact: true })
          .click();
        await dialog.waitFor();

        const [mdDl] = await Promise.all([
          page.waitForEvent("download"),
          dialog
            .getByRole("button", { name: "Download Markdown", exact: true })
            .click(),
        ]);
        assert.ok(mdDl.suggestedFilename().endsWith(".md"));

        await dialog
          .getByRole("button", { name: "Save to library", exact: true })
          .click();
        const savedDialog = workspace.locator(".xt-saved-dialog");
        await savedDialog.waitFor();
        assert.equal(
          await savedDialog
            .getByLabel("Tags (comma separated)", { exact: true })
            .inputValue(),
          "thread",
        );
        await savedDialog
          .getByRole("button", { name: "Save", exact: true })
          .click();
        await savedDialog
          .locator(".xt-saved-list")
          .getByText("[1/4]", { exact: false })
          .waitFor();

        // Clean up saved entry so later checks start cleanly.
        await savedDialog
          .locator(".xt-saved-list")
          .getByRole("button", { name: "Remove", exact: true })
          .first()
          .click();
        await savedDialog
          .getByRole("button", { name: "Confirm remove", exact: true })
          .click();
        await savedDialog
          .getByText("No saved posts yet", { exact: true })
          .waitFor();
        await savedDialog
          .getByRole("button", { name: "Close", exact: true })
          .click();
      },
    );
  } finally {
    await page.close();
  }
}
