// Controller and lightweight modal composer for In-Memory Review Notes. app.ts is glue.
import type { PickItem } from "./palette.ts";
import { reference, unsafePath, type Span } from "./reference.ts";
import { formatReviewNotes, formatReviewNotesForTerminal, ReviewNotes, type ReviewNote } from "./reviewnotes.ts";
import { h, key, showHidden } from "./util.ts";
import { icons } from "./icons.ts";

export const REVIEW_NOTE_COMMANDS = [
  { id: "review.addNote", title: "Review: Add Note on Line…", keys: key("⌥⌘M", "Ctrl+Alt+M") },
  { id: "review.listNotes", title: "Review: Show Notes…" },
  { id: "review.sendNotes", title: "Review: Send Notes to Terminal" },
  { id: "review.copyNotes", title: "Review: Copy Notes" },
  { id: "review.clearNotes", title: "Review: Clear Notes" },
] as const;

export interface NoteTarget {
  path: string;
  span: Span;
}

export interface ReviewNotesDeps {
  target(): NoteTarget | string;
  jump(path: string, line: number): void;
  pick(items: PickItem[], placeholder: string, empty?: string): void;
  copy(text: string): void | Promise<void>;
  terminal(): { paste(text: string): void; focus(): void; bracketedPaste: boolean } | null;
  notify(msg: string): void;
  onChange(): void;
}

let dialogSeq = 0;

/** Manages in-memory review notes, the note composer dialog, and palette/terminal export actions. */
export class ReviewNotesController {
  readonly store = new ReviewNotes();
  readonly el: HTMLElement;
  private box: HTMLElement;
  private titleEl: HTMLElement;
  private refEl: HTMLElement;
  private input: HTMLTextAreaElement;
  private closeBtn: HTMLButtonElement;
  private delBtn: HTMLButtonElement;
  private cancelBtn: HTMLButtonElement;
  private saveBtn: HTMLButtonElement;
  private returnTo: Element | null = null;
  private editing: { target: NoteTarget; existing: ReviewNote | null } | null = null;

  constructor(private deps: ReviewNotesDeps) {
    const seq = ++dialogSeq;
    const titleId = `note-dialog-title-${seq}`;
    const refId = `note-dialog-ref-${seq}`;
    this.titleEl = h("h2", { id: titleId }, "Add review note");
    this.refEl = h("p", { id: refId, class: "note-ref" });
    this.input = h("textarea", {
      class: "note-input",
      rows: "4",
      placeholder: "What should the agent change here?",
      "aria-label": "Review note",
    });
    this.closeBtn = h("button", { class: "icon-btn", type: "button", title: "Close (Esc)", "aria-label": "Close", html: icons.close, onclick: () => this.close() });
    this.delBtn = h("button", { class: "btn note-del", type: "button", hidden: true, onclick: () => this.deleteEditing() }, "Delete");
    this.saveBtn = h("button", { class: "btn primary", type: "button", onclick: () => this.saveEditing() }, "Save note");
    this.cancelBtn = h("button", { class: "btn", type: "button", onclick: () => this.close() }, "Cancel");
    const hint = h("span", { class: "note-hint" }, `Enter to save · ${key("⇧Enter", "Shift+Enter")} for newline`);

    this.box = h(
      "div",
      { class: "upd note-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId, "aria-describedby": refId, tabindex: "-1" },
      h(
        "div",
        { class: "upd-head" },
        h("div", { class: "upd-logo", html: icons.code }),
        h("div", null, this.titleEl, this.refEl),
        this.closeBtn,
      ),
      this.input,
      h("div", { class: "upd-actions note-actions" }, this.delBtn, hint, this.cancelBtn, this.saveBtn),
    );
    this.el = h("div", { class: "overlay upd-overlay", hidden: true }, h("div", { class: "upd-shell" }, this.box));

    this.el.addEventListener("mousedown", (e) => {
      if (e.target === this.el) {
        e.preventDefault();
        this.close();
      }
    });
    // Capture-phase window listener ensures Escape and Tab focus trapping keep working even if
    // focus leaves the dialog (e.g. clicking a toast above the overlay).
    window.addEventListener(
      "keydown",
      (e) => {
        if (!this.isOpen) return;
        this.onDialogKey(e);
      },
      true,
    );
    this.box.addEventListener("keydown", (e) => {
      if (!e.defaultPrevented) this.onDialogKey(e);
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" || e.key === "Tab") {
        if (!e.defaultPrevented) this.onDialogKey(e);
      } else if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        this.saveEditing();
      }
    });
  }

  private focusables(): HTMLElement[] {
    return [this.closeBtn, this.input, ...(this.delBtn.hidden ? [] : [this.delBtn]), this.cancelBtn, this.saveBtn];
  }

  private onDialogKey(e: KeyboardEvent): void {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      return;
    }
    if (e.key === "Tab") {
      const list = this.focusables();
      if (!list.length) return;
      e.preventDefault();
      e.stopPropagation();
      const idx = list.indexOf(document.activeElement as HTMLElement);
      const next =
        idx < 0
          ? e.shiftKey
            ? list[list.length - 1]!
            : list[0]!
          : e.shiftKey
            ? list[(idx === 0 ? list.length : idx) - 1]!
            : list[(idx + 1) % list.length]!;
      next.focus();
    }
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  get count(): number {
    return this.store.count;
  }

  /** Opens the composer for the active file's current line/selection (or edits an existing note there). */
  addOrEdit(explicit?: NoteTarget): void {
    if (this.isOpen) return;
    const t = explicit ?? this.deps.target();
    if (typeof t === "string") return this.deps.notify(t);
    if (unsafePath(t.path)) return this.deps.notify("This file name has control or shell command characters: note refused");
    const existing = this.store.findAt(t.path, t.span) ?? null;
    const span = existing ? existing.span : t.span;
    this.editing = { target: { path: t.path, span }, existing };
    this.titleEl.textContent = existing ? "Edit review note" : "Add review note";
    this.refEl.textContent = showHidden(reference(t.path, span));
    this.input.value = existing ? existing.body : "";
    this.delBtn.hidden = !existing;
    this.saveBtn.textContent = existing ? "Update note" : "Save note";
    this.returnTo = document.activeElement;
    this.el.hidden = false;
    this.input.focus();
  }

  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.editing = null;
    const prev = this.returnTo as HTMLElement | null;
    this.returnTo = null;
    if (prev && prev.isConnected !== false) prev.focus?.();
  }

  private saveEditing(): void {
    const ed = this.editing;
    if (!ed) return;
    const text = this.input.value;
    if (ed.existing) {
      const outcome = this.store.update(ed.existing.id, text);
      if (outcome === "missing") {
        // Store was cleared while the composer was open: save as a new note if non-empty.
        const added = this.store.add(ed.target.path, ed.target.span, text);
        this.deps.onChange();
        this.close();
        this.deps.notify(
          typeof added === "string"
            ? "Review note removed"
            : `Note added on ${showHidden(reference(added.path, added.span))} (${this.store.count} total)`,
        );
        return;
      }
      this.deps.onChange();
      this.close();
      this.deps.notify(outcome === "removed" ? "Review note removed" : `Updated note on ${showHidden(reference(ed.target.path, ed.target.span))}`);
      return;
    }
    const res = this.store.add(ed.target.path, ed.target.span, text);
    if (typeof res === "string") {
      this.deps.notify(res);
      this.input.focus();
      return;
    }
    this.deps.onChange();
    this.close();
    this.deps.notify(`Note added on ${showHidden(reference(res.path, res.span))} (${this.store.count} total)`);
  }

  private deleteEditing(): void {
    const ed = this.editing;
    if (!ed?.existing) return;
    this.store.remove(ed.existing.id);
    this.deps.onChange();
    this.close();
    this.deps.notify("Review note removed");
  }

  /** Lists all notes in the palette; picking one jumps to its file and line. */
  show(): void {
    const list = this.store.list();
    if (!list.length) return this.deps.notify("No review notes yet");
    const items: PickItem[] = list.map((n) => ({
      label: showHidden(reference(n.path, n.span)),
      detail: showHidden(n.body.split("\n")[0] ?? n.body),
      icon: `<span class="sym-kind sym-note" aria-hidden="true">✎</span>`,
      run: () => this.deps.jump(n.path, n.span.from),
    }));
    this.deps.pick(items, `Review notes (${list.length}): type to filter, Enter to jump`);
  }

  /** Copies all notes as a formatted Markdown prompt. */
  copy(): void {
    const list = this.store.list();
    const text = formatReviewNotes(list);
    if (!text) return this.deps.notify("No review notes to copy");
    const msg = `Copied ${list.length} review ${list.length === 1 ? "note" : "notes"}`;
    try {
      const p = this.deps.copy(text);
      if (p && typeof (p as Promise<void>).then === "function") {
        void (p as Promise<void>).then(
          () => this.deps.notify(msg),
          () => this.deps.notify("Couldn't copy review notes to clipboard"),
        );
      } else {
        this.deps.notify(msg);
      }
    } catch {
      this.deps.notify("Couldn't copy review notes to clipboard");
    }
  }

  /** Pastes all notes into the active running terminal without pressing Enter. */
  send(): void {
    const list = this.store.list();
    if (!list.length) return this.deps.notify("No review notes to send");
    const term = this.deps.terminal();
    if (!term) return this.deps.notify("No running terminal to send notes to");
    const text = formatReviewNotesForTerminal(list, term.bracketedPaste);
    if (!text) return this.deps.notify("No review notes to send");
    term.paste(text);
    term.focus();
    this.deps.notify(`Inserted ${list.length} review ${list.length === 1 ? "note" : "notes"} in terminal`);
  }

  /** Clears every in-memory review note. */
  clear(): void {
    const n = this.store.clear();
    if (n > 0) this.deps.onChange();
    this.deps.notify(n ? `Cleared ${n} review ${n === 1 ? "note" : "notes"}` : "No review notes to clear");
  }

  run(id: (typeof REVIEW_NOTE_COMMANDS)[number]["id"]): void {
    switch (id) {
      case "review.addNote": return this.addOrEdit();
      case "review.listNotes": return this.show();
      case "review.sendNotes": return this.send();
      case "review.copyNotes": return this.copy();
      case "review.clearNotes": return this.clear();
    }
  }
}
