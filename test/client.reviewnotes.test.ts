import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { installDom, uninstallDom, FakeEvent } from "./helpers/fakedom.ts";
import {
  formatReviewNotes,
  formatReviewNotesForTerminal,
  MAX_NOTE_CHARS,
  MAX_NOTES,
  ReviewNotes,
} from "../src/client/reviewnotes.ts";
import { noteKey } from "../src/client/keys.ts";
import type { PickItem } from "../src/client/palette.ts";

describe("ReviewNotes store", () => {
  test("adds, updates, deletes and sorts notes by path and line", () => {
    const s = new ReviewNotes();
    const b = s.add("src/b.ts", { from: 20, to: 20 }, "check error path", 100);
    const a2 = s.add("src/a.ts", { from: 30, to: 40 }, "extract helper", 200);
    const a1 = s.add("src/a.ts", { from: 5, to: 5 }, "handle null", 300);
    expect(typeof b).toBe("object");
    expect(typeof a1).toBe("object");
    expect(typeof a2).toBe("object");
    expect(s.count).toBe(3);
    expect(s.list().map((n) => `${n.path}:${n.span.from}`)).toEqual(["src/a.ts:5", "src/a.ts:30", "src/b.ts:20"]);
    expect([...s.noteLines("src/a.ts")].sort((x, y) => x - y)).toEqual([4, 29]);

    // findAt prefers exact span and also finds covering spans
    expect(s.findAt("src/a.ts", { from: 35, to: 35 })?.body).toBe("extract helper");

    // update edits text; empty update deletes the note
    const id = (a1 as { id: string }).id;
    expect(s.update(id, "handle null and undefined")).toBe("updated");
    expect(s.findAt("src/a.ts", { from: 5, to: 5 })?.body).toBe("handle null and undefined");
    expect(s.update(id, "   ")).toBe("removed");
    expect(s.update("missing-id", "x")).toBe("missing");
    expect(s.count).toBe(2);
    expect(s.clear()).toBe(2);
    expect(s.count).toBe(0);
  });

  test("refuses unsafe paths, strips control/bidi characters, and enforces caps", () => {
    const s = new ReviewNotes();
    expect(typeof s.add("x$(id).ts", { from: 1, to: 1 }, "note")).toBe("string");
    expect(typeof s.add("x`id`.ts", { from: 1, to: 1 }, "note")).toBe("string");
    expect(typeof s.add("a\nb.ts", { from: 1, to: 1 }, "note")).toBe("string");
    expect(typeof s.add("a\u202eb.ts", { from: 1, to: 1 }, "note")).toBe("string");
    expect(typeof s.add("src/a.ts", { from: 1, to: 1 }, "   ")).toBe("string");

    const cleaned = s.add("src/a.ts", { from: 1, to: 1 }, "fix \x1b[31mred\u202e\r\nnext line");
    expect(typeof cleaned).toBe("object");
    expect((cleaned as { body: string }).body).toBe("fix [31mred\nnext line");

    const long = s.add("src/a.ts", { from: 2, to: 2 }, "x".repeat(MAX_NOTE_CHARS + 500));
    expect((long as { body: string }).body.length).toBe(MAX_NOTE_CHARS);

    const capped = new ReviewNotes();
    for (let i = 1; i <= MAX_NOTES; i++) expect(typeof capped.add("src/a.ts", { from: i, to: i }, `n${i}`)).toBe("object");
    expect(typeof capped.add("src/a.ts", { from: MAX_NOTES + 1, to: MAX_NOTES + 1 }, "overflow")).toBe("string");
  });
});

describe("formatReviewNotes and terminal safety", () => {
  test("formats Markdown list with path:line and multi-line indentation", () => {
    const s = new ReviewNotes();
    s.add("src/a.ts", { from: 12, to: 12 }, "handle empty input");
    s.add("src/a.ts", { from: 40, to: 52 }, "simplify loop\navoid second allocation");
    const md = formatReviewNotes(s.list());
    expect(md).toBe(
      "Please address these review notes:\n\n" +
        "- `src/a.ts:12` — handle empty input\n" +
        "- `src/a.ts:40-52` — simplify loop\n" +
        "  avoid second allocation",
    );
    expect(md.endsWith("\n")).toBe(false);
  });

  test("for terminal: multi-line under bracketed paste, single line without CR/LF otherwise (never presses Enter)", () => {
    const s = new ReviewNotes();
    s.add("src/a.ts", { from: 10, to: 10 }, "line one\nline two");
    s.add("src/b.ts", { from: 3, to: 7 }, "rename var");
    const list = s.list();

    const bracketed = formatReviewNotesForTerminal(list, true);
    expect(bracketed).toContain("\n- `src/a.ts:10`");
    expect(bracketed.endsWith("\n")).toBe(false);

    const plain = formatReviewNotesForTerminal(list, false);
    expect(plain).not.toMatch(/[\r\n]/);
    expect(plain).toContain("src/a.ts:10: line one line two");
    expect(plain).toContain("src/b.ts:3-7: rename var");
  });

  test("defense in depth: unsafe paths are dropped even if passed directly to formatters", () => {
    const evil = [{ id: "1", path: "x$(rm -rf /).ts", span: { from: 1, to: 1 }, body: "hi", createdAt: 0 }];
    expect(formatReviewNotes(evil)).toBe("");
    expect(formatReviewNotesForTerminal(evil, false)).toBe("");
  });
});

describe("noteKey shortcut routing", () => {
  test("matches Cmd+Option+M on macOS (including Option-composed µ) and Ctrl+Alt+M elsewhere", () => {
    expect(noteKey({ key: "m", metaKey: true, altKey: true }, { isMac: true })).toBe(true);
    expect(noteKey({ key: "µ", code: "KeyM", metaKey: true, altKey: true }, { isMac: true })).toBe(true);
    // A letter produced on another layout (e.g. Dvorak) does not hijack physical KeyM.
    expect(noteKey({ key: "x", code: "KeyM", metaKey: true, altKey: true }, { isMac: true })).toBe(false);
    expect(noteKey({ key: "m", metaKey: true, altKey: true, shiftKey: true }, { isMac: true })).toBe(false);
    expect(noteKey({ key: "m", ctrlKey: true, altKey: true }, { isMac: false })).toBe(true);
    expect(noteKey({ key: "m", metaKey: true, altKey: true }, { isMac: false })).toBe(false);
  });
});

describe("ReviewNotesController", () => {
  let Ctl: typeof import("../src/client/reviewnotesctl.ts").ReviewNotesController;

  beforeAll(async () => {
    installDom({ platform: "MacIntel" });
    ({ ReviewNotesController: Ctl } = await import("../src/client/reviewnotesctl.ts?reviewnotes"));
  });
  afterAll(() => uninstallDom());

  function setup(opts: { bracketedPaste?: boolean; hasTerm?: boolean } = {}) {
    const toasts: string[] = [];
    const copied: string[] = [];
    const pasted: string[] = [];
    const jumped: [string, number][] = [];
    let picked: { items: PickItem[]; title: string } | null = null;
    let changes = 0;
    let target: { path: string; span: { from: number; to: number } } | string = { path: "src/app.ts", span: { from: 12, to: 15 } };

    const ctl = new Ctl({
      target: () => target,
      jump: (p, l) => jumped.push([p, l]),
      pick: (items, title) => (picked = { items, title }),
      copy: (t) => void copied.push(t),
      terminal: () =>
        opts.hasTerm === false
          ? null
          : { paste: (t) => pasted.push(t), focus: () => {}, bracketedPaste: opts.bracketedPaste ?? true },
      notify: (m) => toasts.push(m),
      onChange: () => changes++,
    });
    const priv = ctl as unknown as { input: { value: string; dispatchEvent(e: Event): void }; delBtn: { hidden: boolean }; saveBtn: { textContent: string } };
    return { ctl, priv, toasts, copied, pasted, jumped, getPicked: () => picked, getChanges: () => changes, setTarget: (t: typeof target) => (target = t) };
  }

  test("adds, edits, lists, copies, sends to terminal and clears notes", () => {
    const s = setup({ bracketedPaste: true });
    s.ctl.addOrEdit();
    expect(s.ctl.isOpen).toBe(true);
    expect(s.priv.delBtn.hidden).toBe(true);

    // Shift+Enter keeps composer open; Enter saves
    s.priv.input.value = "check null";
    s.priv.input.dispatchEvent(new FakeEvent("keydown", { key: "Enter", shiftKey: true }));
    expect(s.ctl.isOpen).toBe(true);
    s.priv.input.dispatchEvent(new FakeEvent("keydown", { key: "Enter" }));
    expect(s.ctl.isOpen).toBe(false);
    expect(s.ctl.count).toBe(1);
    expect(s.getChanges()).toBe(1);

    // Re-opening on the same line enters edit mode with Delete visible
    s.ctl.addOrEdit();
    expect(s.priv.delBtn.hidden).toBe(false);
    expect(s.priv.input.value).toBe("check null");
    s.priv.input.value = "check null before parse";
    s.priv.input.dispatchEvent(new FakeEvent("keydown", { key: "Enter" }));
    expect(s.ctl.store.list()[0]!.body).toBe("check null before parse");

    // Show opens palette pick list with path:line as label and note body as detail; selecting jumps
    s.ctl.show();
    const pick = s.getPicked();
    expect(pick).not.toBeNull();
    expect(pick!.items.length).toBe(1);
    expect(pick!.items[0]!.label).toBe("src/app.ts:12-15");
    expect(pick!.items[0]!.detail).toBe("check null before parse");
    pick!.items[0]!.run();
    expect(s.jumped).toEqual([["src/app.ts", 12]]);

    // Copy & Send to terminal
    s.ctl.copy();
    expect(s.copied[0]).toContain("`src/app.ts:12-15` — check null before parse");
    s.ctl.send();
    expect(s.pasted[0]).toContain("`src/app.ts:12-15` — check null before parse");

    // Clear removes all notes
    s.ctl.clear();
    expect(s.ctl.count).toBe(0);
  });

  test("send without bracketed paste collapses to a single line; refuses when no running terminal", () => {
    const s = setup({ bracketedPaste: false });
    s.ctl.store.add("src/a.ts", { from: 4, to: 4 }, "first\nsecond");
    s.ctl.send();
    expect(s.pasted.length).toBe(1);
    expect(s.pasted[0]).not.toMatch(/[\r\n]/);

    const noTerm = setup({ hasTerm: false });
    noTerm.ctl.store.add("src/a.ts", { from: 4, to: 4 }, "note");
    noTerm.ctl.send();
    expect(noTerm.toasts.at(-1)).toMatch(/No running terminal/);
  });

  test("refuses unsafe file names when opening composer", () => {
    const s = setup();
    s.setTarget({ path: "bad$(cmd).ts", span: { from: 1, to: 1 } });
    s.ctl.addOrEdit();
    expect(s.ctl.isOpen).toBe(false);
    expect(s.toasts.at(-1)).toMatch(/control or shell command/);
  });

  test("composer guards re-entry, respects IME Escape, traps Tab focus, and handles clipboard errors", async () => {
    const toasts: string[] = [];
    const ctl = new Ctl({
      target: () => ({ path: "src/app.ts", span: { from: 3, to: 3 } }),
      jump: () => {},
      pick: () => {},
      copy: () => Promise.reject(new Error("denied")),
      terminal: () => null,
      notify: (m) => toasts.push(m),
      onChange: () => {},
    });
    const priv = ctl as unknown as {
      input: HTMLElement & { value: string };
      box: HTMLElement;
      cancelBtn: HTMLElement;
      saveBtn: HTMLElement;
      closeBtn: HTMLElement;
    };
    ctl.addOrEdit();
    priv.input.value = "draft text";
    // Re-opening while already open must not wipe draft text.
    ctl.addOrEdit({ path: "src/other.ts", span: { from: 99, to: 99 } });
    expect(priv.input.value).toBe("draft text");

    // IME composing Escape must not close the dialog.
    priv.input.dispatchEvent(new FakeEvent("keydown", { key: "Escape", isComposing: true }));
    expect(ctl.isOpen).toBe(true);

    // Tab cycles through dialog focusables without escaping.
    priv.saveBtn.focus();
    priv.box.dispatchEvent(new FakeEvent("keydown", { key: "Tab" }));
    expect(document.activeElement).toBe(priv.closeBtn);
    priv.box.dispatchEvent(new FakeEvent("keydown", { key: "Tab", shiftKey: true }));
    expect(document.activeElement).toBe(priv.saveBtn);

    // Real Escape on dialog closes it.
    priv.box.dispatchEvent(new FakeEvent("keydown", { key: "Escape" }));
    expect(ctl.isOpen).toBe(false);

    // Rejected clipboard copy notifies clearly instead of claiming success.
    ctl.store.add("src/app.ts", { from: 3, to: 3 }, "fix");
    ctl.copy();
    await Bun.sleep(10);
    expect(toasts.at(-1)).toMatch(/Couldn't copy/i);
  });

  test("DiffView.noteLine clamps EOF deletions and resets clicked line on reload or hunk step", async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const origRaf = g.requestAnimationFrame;
    const origCaf = g.cancelAnimationFrame;
    const origRo = g.ResizeObserver;
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};
    g.ResizeObserver = class { observe() {} disconnect() {} };
    try {
      const { DiffView } = await import("../src/client/diffview.ts?reviewnotes-diff");
      const dv = new DiffView({ path: "src/a.ts", letter: "M", label: "Modified", vs: "vs HEAD" }, "ts", 13);
      // Pure deletion at EOF: 4 old lines → 2 new lines (hk.b0 === 2, so b0 + 1 would be 3 > 2).
      dv.setTexts("one\ntwo\nthree\nfour\n", "one\ntwo\n");
      expect(dv.noteLine()).toBe(2);

      // Two hunks: setting a clicked line then stepping hunk resets selectedLine to the new hunk.
      dv.setTexts("a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n", "A\nb\nc\nd\ne\nf\ng\nh\ni\nJ\n");
      (dv as unknown as { selectedLine: number }).selectedLine = 5;
      expect(dv.noteLine()).toBe(5);
      dv.showHunk(1);
      expect(dv.noteLine()).toBe(10);
      // Reload with different hunk count also resets selectedLine.
      (dv as unknown as { selectedLine: number }).selectedLine = 7;
      dv.setTexts("a\n", "b\n");
      expect(dv.noteLine()).toBe(1);
      dv.dispose();
    } finally {
      g.requestAnimationFrame = origRaf;
      g.cancelAnimationFrame = origCaf;
      g.ResizeObserver = origRo;
    }
  });
});
