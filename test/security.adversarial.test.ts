import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { imageRefusal, MAX_SVG_USES, svgUseExpansion } from "../src/client/imagecheck.ts";
import { Terminal } from "../src/client/term/terminal.ts";
import { ModeTracker, modesPrefix } from "../src/server/pty.ts";
import { Updater } from "../src/server/update.ts";
import { Git, gitDirFilesOk } from "../src/server/git.ts";
import { formatReviewNotesForTerminal, ReviewNotes } from "../src/client/reviewnotes.ts";
import { installDom, uninstallDom } from "./helpers/fakedom.ts";

describe("Adversarial review regression tests", () => {
  test("1. app.ts has no stranded right.push() outside renderStatus()", async () => {
    const src = await Bun.file(path.join(import.meta.dir, "..", "src", "client", "app.ts")).text();
    const matches = src.match(/const noteCount = this\.reviewNotes\.count;/g) ?? [];
    expect(matches.length).toBe(1);
  });

  test("2. UTF-16 SVG <use> bomb is detected and refused", () => {
    let svg = '<svg xmlns="http://www.w3.org/2000/svg"><defs><rect id="l0"/>';
    for (let lvl = 1; lvl <= 6; lvl++) svg += `<g id="l${lvl}">${`<use href="#l${lvl - 1}"/>`.repeat(10)}</g>`;
    svg += '</defs><use href="#l6"/></svg>';
    const u16 = new Uint8Array(2 + svg.length * 2);
    u16[0] = 0xff;
    u16[1] = 0xfe;
    for (let i = 0; i < svg.length; i++) {
      const c = svg.charCodeAt(i);
      u16[2 + i * 2] = c & 0xff;
      u16[2 + i * 2 + 1] = c >> 8;
    }
    expect(imageRefusal(u16, "image/svg+xml")).toMatch(/too many|unsafe|cannot/i);
  });

  test("3a. SVG internal DTD / <!ENTITY> is refused", () => {
    const svg = '<!DOCTYPE svg [<!ENTITY p "#">]><svg><defs><rect id="l0"/></defs><use href="&p;l0"/></svg>';
    expect(svgUseExpansion(svg)).toBeGreaterThan(MAX_SVG_USES);
  });

  test("3b. Chained <use id=... href=...> bomb is refused", () => {
    let svg = '<svg><defs><rect id="u0"/>';
    for (let lvl = 1; lvl <= 6; lvl++) {
      svg += `<g id="g${lvl}">${`<use href="#u${lvl - 1}"/>`.repeat(10)}</g><use id="u${lvl}" href="#g${lvl}"/>`;
    }
    svg += '</defs><use href="#u6"/></svg>';
    expect(svgUseExpansion(svg)).toBeGreaterThan(MAX_SVG_USES);
  });

  test("3c. Attribute-in-attribute spoofing, dual href, and underscore prefix cannot bypass svgUseExpansion", () => {
    // Fake href inside title attribute before real href
    let spoof = '<svg><defs><rect id="l0"/>';
    for (let lvl = 1; lvl <= 6; lvl++) spoof += `<g title='id="fake"' id="l${lvl}">${`<use title='href="x"' href="#l${lvl - 1}"/>`.repeat(10)}</g>`;
    spoof += '</defs><use title=\'href="x"\' href="#l6"/></svg>';
    expect(svgUseExpansion(spoof)).toBeGreaterThan(MAX_SVG_USES);

    // Dual xlink:href="" + href="#..."
    let dual = '<svg><defs><rect id="l0"/>';
    for (let lvl = 1; lvl <= 6; lvl++) dual += `<g id="l${lvl}">${`<use xlink:href="" href="#l${lvl - 1}"/>`.repeat(10)}</g>`;
    dual += '</defs><use xlink:href="" href="#l6"/></svg>';
    expect(svgUseExpansion(dual)).toBeGreaterThan(MAX_SVG_USES);

    // Underscore namespace prefix <_:use>
    let under = '<svg xmlns:_="http://www.w3.org/2000/svg"><defs><rect id="l0"/>';
    for (let lvl = 1; lvl <= 6; lvl++) under += `<g id="l${lvl}">${`<_:use href="#l${lvl - 1}"/>`.repeat(10)}</g>`;
    under += '</defs><_:use href="#l6"/></svg>';
    expect(svgUseExpansion(under)).toBeGreaterThan(MAX_SVG_USES);
  });

  test("3d. Unclosed quotes/tags in SVG stay strictly linear (no O(n^2) freeze)", () => {
    const hostile = '<a "'.repeat(15_000);
    const t0 = performance.now();
    expect(svgUseExpansion(hostile)).toBe(0);
    expect(performance.now() - t0).toBeLessThan(80);
  });

  test("4. ModeTracker.state() preserves pending UTF-8 lead bytes across chunk boundaries", () => {
    const t = new ModeTracker();
    // Chunk 0: enable bracketed paste, then end with 0xC2 (first byte of C1 DCS U+0090 = 0xC2 0x90)
    t.write(new Uint8Array([0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x30, 0x34, 0x68, 0xc2]));
    const st = t.state();
    // Clone from saved state, then feed second byte 0x90 + C1 CSI ?2004l + ST
    const restored = ModeTracker.from(st);
    const tail = new Uint8Array([0x90, 0x0a, 0xc2, 0x9b, ...new TextEncoder().encode("?2004l\x1b\\")]);
    t.write(tail);
    restored.write(tail);
    expect(t.modes.get(2004)).toBe(true);
    expect(restored.modes.get(2004)).toBe(true);
    expect(modesPrefix(restored.modes)).toBe(modesPrefix(t.modes));
  });

  test("4b. ModeTracker.stateRestoreBytes keeps reconnecting client inside an unclosed DCS string", () => {
    const live = new Terminal(80, 24, { reply: () => {} });
    const tracker = new ModeTracker();
    // Program enables bracketed paste and opens a DCS string that stays open across reconnect.
    const before = new TextEncoder().encode("\x1b[?2004h\x1bPpayload-in-progress");
    live.write(before);
    tracker.write(before);
    expect(tracker.inGround).toBe(false);

    // Fresh client receives modesPrefix + stateRestoreBytes(), then the remaining live output
    // containing a C1 CSI ?2004l inside the still-open DCS string followed by ST.
    const reconnected = new Terminal(80, 24, { reply: () => {} });
    reconnected.write(modesPrefix(tracker.modes));
    reconnected.write(tracker.stateRestoreBytes());
    const after = new Uint8Array([0xc2, 0x9b, ...new TextEncoder().encode("?2004l\x1b\\done")]);
    live.write(after);
    tracker.write(after);
    reconnected.write(after);
    expect(live.modes.bracketedPaste).toBe(true);
    expect(reconnected.modes.bracketedPaste).toBe(true);
    expect(tracker.modes.get(2004)).toBe(true);
  });

  test("5a. git configIncludePaths catches inline header, mid-value quote, continuation, and unspaced comments", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-cfg-")));
    const fifo = path.join(dir, "evil.fifo");
    Bun.spawnSync(["mkfifo", fifo]);
    const cases = [
      `[include] path = ${fifo}\n`,
      `[include]\n\tpath = ""${fifo}\n`,
      `[include]\n\tpath = ${path.dirname(fifo)}/"evil.fifo"\n`,
      `[include]\n\tpath = ${fifo}#comment\n`,
      `[include]\n\tpath = ${path.dirname(fifo)}/\\\nevil.fifo\n`,
      `[includeIf "gitdir:/\\"x/"]\n\tpath = ${fifo}\n`,
      `[core]\n\texcludesFile = ${fifo}\n`,
    ];
    try {
      for (const [i, cfg] of cases.entries()) {
        const gdir = path.join(dir, `g${i}`);
        await mkdir(gdir);
        await writeFile(path.join(gdir, "config"), cfg);
        expect([cfg.trim(), gitDirFilesOk(gdir)]).toEqual([cfg.trim(), false]);
      }
      // Legitimate [include] path = /dev/null must NOT disable git.
      const okDir = path.join(dir, "ok");
      await mkdir(okDir);
      await writeFile(path.join(okDir, "config"), "[include]\n\tpath = /dev/null\n");
      expect(gitDirFilesOk(okDir)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("5b. .git/logs/refs/stash pointing to a FIFO turns git off", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-stash-")));
    try {
      const gdir = path.join(dir, ".git");
      await mkdir(path.join(gdir, "logs", "refs"), { recursive: true });
      Bun.spawnSync(["mkfifo", path.join(gdir, "logs", "refs", "stash")]);
      expect(gitDirFilesOk(gdir)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("5c. user global core.excludesFile is NOT disabled by HARDEN", async () => {
    const src = await Bun.file(path.join(import.meta.dir, "..", "src", "server", "git.ts")).text();
    expect(src).not.toContain('"core.excludesFile=/dev/null"');
  });

  test("6. Updater pins rel.html_url to the repo's releases path and rejects ports/userinfo in pinnedUrl", async () => {
    const fetchFn = (async () =>
      Response.json({
        tag_name: "v1.1.0",
        html_url: "https://github.com/attacker/phish",
        body: "Notes",
        assets: [
          { name: "SHA256SUMS", browser_download_url: "https://user@github.com:8443/r/SHA256SUMS" },
          { name: "SHA256SUMS.sig", browser_download_url: "https://github.com/r/SHA256SUMS.sig" },
          { name: "codeviewer-1.1.0-linux-x64", browser_download_url: "https://github.com/r/bin" },
        ],
      })) as typeof fetch;
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-upd-pin-")));
    try {
      const u = new Updater({
        version: "1.0.0",
        fetch: fetchFn,
        install: { kind: "cli", target: path.join(dir, "cv"), asset: (v) => `codeviewer-${v}-linux-x64` },
      });
      const info = await u.check(true);
      expect(info.url).toMatch(/^https:\/\/github\.com\/BackendStack21\/codeviewer\/releases\b/);
      await expect(u.apply()).rejects.toThrow(/refusing to download/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("7. ReviewNotes strips tabs in plain-shell paste and strips invisible tag chars", () => {
    const s = new ReviewNotes();
    s.add("src/a.ts", { from: 1, to: 1 }, "hello\tworld\u{E0041}!");
    const list = s.list();
    expect(list[0]!.body).toBe("hello\tworld!");
    const plain = formatReviewNotesForTerminal(list, false);
    expect(plain).not.toContain("\t");
  });

  test("8. ReviewNotesController update to only control chars reports removal, and show() puts path:line as label", async () => {
    installDom({ platform: "Linux x86_64" });
    try {
      const { ReviewNotesController } = await import("../src/client/reviewnotesctl.ts?adv-test");
      const toasts: string[] = [];
      let picked: { label: string; detail?: string }[] = [];
      const ctl = new ReviewNotesController({
        target: () => ({ path: "src/app.ts", span: { from: 5, to: 5 } }),
        jump: () => {},
        pick: (items) => (picked = items),
        copy: () => {},
        terminal: () => null,
        notify: (m) => toasts.push(m),
        onChange: () => {},
      });
      ctl.store.add("src/app.ts", { from: 5, to: 5 }, "initial note");
      ctl.show();
      expect(picked[0]!.label).toBe("src/app.ts:5");
      expect(picked[0]!.detail).toBe("initial note");

      // Edit existing note to only bidi control -> deleted, toast must say removed
      ctl.addOrEdit();
      const priv = ctl as unknown as { input: { value: string }; saveEditing(): void };
      priv.input.value = "\u202e";
      priv.saveEditing();
      expect(ctl.count).toBe(0);
      expect(toasts.at(-1)).toMatch(/removed/i);
    } finally {
      uninstallDom();
    }
  });

  test("9. docs/site.js rejects port/userinfo/query/hash on download URLs and validates tag/asset names", async () => {
    const src = await Bun.file(path.join(import.meta.dir, "..", "docs", "site.js")).text();
    expect(src).toContain("!u.port");
    expect(src).toContain("!u.username");
    expect(src).toContain("!u.search");
    expect(src).toContain("!u.hash");
    expect(src).toMatch(/SAFE_NAME\s*=\s*\/\^\[A-Za-z0-9\]/);
  });
});
