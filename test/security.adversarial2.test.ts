import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { imageRefusal, MAX_SVG_USES, svgUseExpansion } from "../src/client/imagecheck.ts";
import { Terminal } from "../src/client/term/terminal.ts";
import { ModeTracker, modesPrefix } from "../src/server/pty.ts";
import { Git, gitDirFilesOk } from "../src/server/git.ts";
import { unsafePath } from "../src/client/reference.ts";
import { FakeElement, FakeEvent, installDom, uninstallDom } from "./helpers/fakedom.ts";

describe("Round 2 adversarial regression tests", () => {
  test("F1. DOCTYPE SYSTEM literal containing <!-- cannot hide an SVG <use> bomb or internal DTD", () => {
    let bomb = '<!DOCTYPE svg SYSTEM "<!--"><svg xmlns="http://www.w3.org/2000/svg"><defs><rect id="l0"/>';
    for (let lvl = 1; lvl <= 6; lvl++) bomb += `<g id="l${lvl}">${`<use href="#l${lvl - 1}"/>`.repeat(10)}</g>`;
    bomb += '</defs><use href="#l6"/></svg>';
    expect(svgUseExpansion(bomb)).toBeGreaterThan(MAX_SVG_USES);

    const hiddenDtd = '<!DOCTYPE svg SYSTEM "<!--" [<!ENTITY a "b">]><svg><!-- " --></svg>';
    expect(svgUseExpansion(hiddenDtd)).toBeGreaterThan(MAX_SVG_USES);
  });

  test("F2. XML numeric character references with leading zeros cannot bypass svgUseExpansion", () => {
    let svg = '<svg xmlns="http://www.w3.org/2000/svg"><defs><rect id="l0"/>';
    for (let lvl = 1; lvl <= 6; lvl++) svg += `<g id="l${lvl}">${`<use href="&#00000035;l${lvl - 1}"/>`.repeat(10)}</g>`;
    svg += '</defs><use href="&#x0000023;l6"/></svg>';
    expect(svgUseExpansion(svg)).toBeGreaterThan(MAX_SVG_USES);
  });

  test("F3. Dual xml:id + id attributes on an element cannot blind svgUseExpansion", () => {
    let svg = '<svg xmlns="http://www.w3.org/2000/svg"><defs><rect id="l0"/>';
    for (let lvl = 1; lvl <= 6; lvl++) svg += `<g xml:id="fake${lvl}" id="l${lvl}">${`<use href="#l${lvl - 1}"/>`.repeat(10)}</g>`;
    svg += '</defs><use href="#l6"/></svg>';
    expect(svgUseExpansion(svg)).toBeGreaterThan(MAX_SVG_USES);
  });

  test("F4. Deeply nested <g id=...> wrapping many <use> stays linear (no O(depth*uses) DoS)", () => {
    const depth = 3000;
    const uses = 2000;
    let open = "";
    let close = "";
    for (let i = 0; i < depth; i++) {
      open += `<g id="g${i}">`;
      close += "</g>";
    }
    const svg = `<svg>${open}<rect id="x"/>${'<use href="#x"/>'.repeat(uses)}${close}</svg>`;
    const t0 = performance.now();
    expect(svgUseExpansion(svg)).toBe(uses);
    expect(performance.now() - t0).toBeLessThan(80);
  });

  test("F5. UTF-32LE and UTF-32BE SVGs are refused by imageRefusal", () => {
    const svg = "<svg/>";
    const u32le = new Uint8Array(4 + svg.length * 4);
    u32le.set([0xff, 0xfe, 0x00, 0x00], 0);
    for (let i = 0; i < svg.length; i++) u32le[4 + i * 4] = svg.charCodeAt(i);
    expect(imageRefusal(u32le, "image/svg+xml")).toMatch(/too many|safely|unsupported/i);

    const u32be = new Uint8Array(4 + svg.length * 4);
    u32be.set([0x00, 0x00, 0xfe, 0xff], 0);
    for (let i = 0; i < svg.length; i++) u32be[4 + i * 4 + 3] = svg.charCodeAt(i);
    expect(imageRefusal(u32be, "image/svg+xml")).toMatch(/too many|safely|unsupported/i);
  });

  test("F6. ModeTracker bounds params/prefix/inter to prevent O(N^2) replay-ring OOM", () => {
    const t = new ModeTracker();
    t.write(new TextEncoder().encode("\x1b[" + ";".repeat(5_000)));
    expect(t.state().params.length).toBeLessThanOrEqual(64);
  });

  test("F7. UTF-8 BOM arriving mid-CSI does not desync Terminal and ModeTracker", () => {
    const live = new Terminal(80, 24, { reply: () => {} });
    const tracker = new ModeTracker();
    const c1 = new TextEncoder().encode("\x1b[?2004h\x1b[?2004");
    const c2 = new Uint8Array([0xef, 0xbb, 0xbf, 0x6c]);
    live.write(c1);
    tracker.write(c1);
    live.write(c2);
    tracker.write(c2);
    expect(tracker.modes.get(2004)).toBe(live.modes.bracketedPaste);
  });

  test("F8. ModeTracker.stateRestoreBytes preserves bare ESC [ so split ?2004h stays in sync", () => {
    const live = new Terminal(80, 24, { reply: () => {} });
    const tracker = new ModeTracker();
    const before = new TextEncoder().encode("\x1b[");
    live.write(before);
    tracker.write(before);

    const reconnected = new Terminal(80, 24, { reply: () => {} });
    reconnected.write(modesPrefix(tracker.modes));
    reconnected.write(tracker.stateRestoreBytes());
    const after = new TextEncoder().encode("?2004h");
    live.write(after);
    tracker.write(after);
    reconnected.write(after);
    expect(live.modes.bracketedPaste).toBe(true);
    expect(reconnected.modes.bracketedPaste).toBe(true);
  });

  test("F9. gitDirFilesOk refuses ~user/ and %(prefix)/ path interpolation in include.path and core.excludesFile", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-interp-")));
    try {
      const cases = [
        "[include]\n\tpath = ~root/../dev/zero\n",
        "[include]\n\tpath = %(prefix)/../../dev/zero\n",
        "[core]\n\texcludesFile = ~nobody/evil\n",
        "[core]\n\texcludesFile = %(prefix)/evil\n",
      ];
      for (const [i, cfg] of cases.entries()) {
        const gdir = path.join(dir, `g${i}`);
        await mkdir(gdir);
        await writeFile(path.join(gdir, "config"), cfg);
        expect([cfg.trim(), gitDirFilesOk(gdir)]).toEqual([cfg.trim(), false]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F10 / E8. relative core.excludesFile checks viewed root (subdir/worktree) and allows directory name collisions", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-rel-")));
    try {
      const gdir = path.join(dir, ".git");
      const sub = path.join(dir, "sub");
      await mkdir(path.join(gdir, "hooks"), { recursive: true });
      await mkdir(sub, { recursive: true });
      // Case A: relative excludesFile matching a FIFO inside the viewed subdir (`sub`) must be refused
      const fifo = path.join(sub, "evil.fifo");
      Bun.spawnSync(["mkfifo", fifo]);
      await writeFile(path.join(gdir, "config"), "[core]\n\texcludesFile = evil.fifo\n");
      expect(gitDirFilesOk(gdir, sub)).toBe(false);

      // Case B: relative excludesFile colliding with a normal directory (.git/hooks) must NOT disable git
      await writeFile(path.join(gdir, "config"), "[core]\n\texcludesFile = hooks\n");
      expect(gitDirFilesOk(gdir, sub)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F11. .git file with trailing-space gitdir target does not bypass preflight", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-sp-")));
    const evilDir = path.join(dir, ".evil ");
    const fifo = path.join(evilDir, "config");
    try {
      Bun.spawnSync(["git", "init", "--bare", "-q", evilDir]);
      await rm(fifo);
      Bun.spawnSync(["mkfifo", fifo]);
      await writeFile(path.join(dir, ".git"), "gitdir: .evil \n");
      const outcome = await Promise.race([
        Git.open(dir).then((g) => (g ? "opened" : "null")),
        Bun.sleep(1500).then(() => "timeout"),
      ]);
      expect(outcome).toBe("null");
    } finally {
      Bun.spawn(["sh", "-c", `exec 3>"$1" && exec 3>&-`, "--", fifo], { stdout: "ignore", stderr: "ignore" });
      await Bun.sleep(100);
      await rm(dir, { recursive: true, force: true });
    }
  }, 10_000);

  test("F12. FIFO at the loose ref target of HEAD turns git off", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "cv-git-headref-")));
    try {
      const gdir = path.join(dir, ".git");
      await mkdir(path.join(gdir, "refs", "heads"), { recursive: true });
      await writeFile(path.join(gdir, "HEAD"), "ref: refs/heads/main\n");
      Bun.spawnSync(["mkfifo", path.join(gdir, "refs", "heads", "main")]);
      expect(gitDirFilesOk(gdir)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F13 / F14. docs/site.js strictly validates download URL path segments and rejects leading dash or .. in names/tags", async () => {
    const src = await Bun.file(path.join(import.meta.dir, "..", "docs", "site.js")).text();
    // Must not allow arbitrary characters like ; | & $ ( ) in safeDownloadUrl pathname
    expect(src).toMatch(/releases\/download\/\[A-Za-z0-9\]/);
    // SAFE_NAME must not permit leading '-'
    expect(src).toMatch(/SAFE_NAME\s*=\s*\/\^\[A-Za-z0-9\]/);
  });

  test("F15. unsafePath rejects Unicode tag characters and shell process substitution", () => {
    expect(unsafePath("src/a\u{E0049}.ts")).toBe(true);
    expect(unsafePath("src/a<(id).ts")).toBe(true);
    expect(unsafePath("src/a>(id).ts")).toBe(true);
    expect(unsafePath("src/a=(id).ts")).toBe(true);
    expect(unsafePath("src/$param.tsx")).toBe(false);
  });

  test("F16. TerminalView.paste strips C0 signal bytes (Ctrl-C/D/Z/\\) in bracketed-paste mode", async () => {
    const src = await Bun.file(path.join(import.meta.dir, "..", "src", "client", "term", "view.ts")).text();
    expect(src).toContain("\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f");
  });

  test("E1 / E2. ReviewNotesController traps Escape/Tab on window even when focus is on body, and gives unique IDs", async () => {
    installDom({ platform: "Linux x86_64" });
    try {
      const { ReviewNotesController } = await import("../src/client/reviewnotesctl.ts?adv2");
      const mk = () =>
        new ReviewNotesController({
          target: () => ({ path: "src/a.ts", span: { from: 1, to: 1 } }),
          jump: () => {},
          pick: () => {},
          copy: () => {},
          terminal: () => null,
          notify: () => {},
          onChange: () => {},
        });
      const ctl1 = mk();
      const ctl2 = mk();
      const box1 = (ctl1 as unknown as { box: FakeElement }).box;
      const box2 = (ctl2 as unknown as { box: FakeElement }).box;
      expect(box1.getAttribute("aria-labelledby")).not.toBe(box2.getAttribute("aria-labelledby"));

      ctl1.addOrEdit();
      // Move focus outside dialog (simulates clicking toast/body)
      (document.body as unknown as FakeElement).focus();
      window.dispatchEvent(new FakeEvent("keydown", { key: "Tab" }));
      expect(document.activeElement).not.toBe(document.body);
      window.dispatchEvent(new FakeEvent("keydown", { key: "Escape" }));
      expect(ctl1.isOpen).toBe(false);
    } finally {
      uninstallDom();
    }
  });

  test("E4 / E5. CodeView.setNoteLines does not schedule detached hidden views; clearSelection clears DOM selection", async () => {
    installDom({ platform: "MacIntel" });
    const g = globalThis as unknown as Record<string, unknown>;
    const origRaf = g.requestAnimationFrame;
    const origCaf = g.cancelAnimationFrame;
    const origRo = g.ResizeObserver;
    const origGcs = g.getComputedStyle;
    let rafCalls = 0;
    g.requestAnimationFrame = () => ++rafCalls;
    g.cancelAnimationFrame = () => {};
    g.ResizeObserver = class { observe() {} disconnect() {} };
    g.getComputedStyle = () => ({ getPropertyValue: () => "monospace" });
    let cleared = 0;
    const origGetSel = window.getSelection;
    const origGetCtx = (FakeElement.prototype as unknown as Record<string, unknown>).getContext;
    (FakeElement.prototype as unknown as Record<string, unknown>).getContext = () => ({ font: "", measureText: () => ({ width: 8 }) });
    try {
      const { CodeView } = await import("../src/client/codeview.ts?adv2");
      const cv = new CodeView("ts", 13);
      cv.setText("one\ntwo\nthree\n");
      cv.setVisible(false);
      rafCalls = 0;
      cv.setNoteLines(new Set([0]));
      expect(rafCalls).toBe(0);

      // clearSelection clears window.getSelection when selection is inside cv.el
      (window as unknown as { getSelection: unknown }).getSelection = () => ({
        rangeCount: 1,
        isCollapsed: false,
        anchorNode: cv.el,
        focusNode: cv.el,
        removeAllRanges: () => cleared++,
      });
      cv.clearSelection();
      expect(cleared).toBe(1);
      cv.dispose();
    } finally {
      (FakeElement.prototype as unknown as Record<string, unknown>).getContext = origGetCtx;
      (window as unknown as { getSelection: unknown }).getSelection = origGetSel;
      g.requestAnimationFrame = origRaf;
      g.cancelAnimationFrame = origCaf;
      g.ResizeObserver = origRo;
      g.getComputedStyle = origGcs;
      uninstallDom();
    }
  });

  test("E6. DiffView clicking a .dr-del row resolves its hunk line directly without needing surviving DOM siblings", async () => {
    installDom({ platform: "MacIntel" });
    const g = globalThis as unknown as Record<string, unknown>;
    const origRaf = g.requestAnimationFrame;
    const origCaf = g.cancelAnimationFrame;
    const origRo = g.ResizeObserver;
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};
    g.ResizeObserver = class { observe() {} disconnect() {} };
    try {
      const { DiffView } = await import("../src/client/diffview.ts?adv2-diff");
      const dv = new DiffView({ path: "src/a.ts", letter: "M", label: "Modified", vs: "vs HEAD" }, "ts", 13);
      // Hunk 0 at line 1, Hunk 1 is a deletion at old lines 11..15 (new line 11)
      const oldL = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
      const newL = ["LINE1", ...Array.from({ length: 9 }, (_, i) => `line${i + 2}`), ...Array.from({ length: 5 }, (_, i) => `line${i + 16}`)].join("\n") + "\n";
      dv.setTexts(oldL, newL);
      // Simulate clicking an isolated .dr-del row with old line 13 and NO siblings in DOM
      const delRow = new FakeElement("div");
      delRow.className = "dr dr-del";
      const dn1 = new FakeElement("span");
      dn1.className = "dn";
      dn1.textContent = "13";
      const dn2 = new FakeElement("span");
      dn2.className = "dn";
      dn2.textContent = "";
      delRow.append(dn1, dn2);
      const rowsEl = (dv.el as unknown as FakeElement).querySelector(".diff-rows")!;
      rowsEl.dispatchEvent(new FakeEvent("click", { target: delRow }));
      expect(dv.noteLine()).toBe(11);
      dv.dispose();
    } finally {
      g.requestAnimationFrame = origRaf;
      g.cancelAnimationFrame = origCaf;
      g.ResizeObserver = origRo;
      uninstallDom();
    }
  });
});
