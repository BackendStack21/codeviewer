// In-memory review notes for agent workflows: attach notes to `path:line` or `path:from-to`,
// format them as a clean Markdown review prompt for clipboard or terminal paste. Pure, no DOM.
// Nothing is ever written to disk or sent anywhere (lost on reload, like Checkpoints).

import { reference, unsafePath, type Span } from "./reference.ts";

export const MAX_NOTES = 200;
export const MAX_NOTE_CHARS = 4000;

export interface ReviewNote {
  id: string;
  path: string;
  span: Span;
  body: string;
  createdAt: number;
}

/** Strips control characters, bidi overrides and Unicode tag characters from note text, keeping newlines and tabs. */
// eslint-disable-next-line no-control-regex
const UNSAFE_NOTE_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u{E0000}-\u{E007F}]/gu;

function cleanBody(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(UNSAFE_NOTE_CHARS, "").trim().slice(0, MAX_NOTE_CHARS).trim();
}

function normSpan(span: Span): Span {
  const a = Math.max(1, Math.floor(span.from) || 1);
  const b = Math.max(a, Math.floor(span.to) || a);
  return { from: a, to: b };
}

/** In-memory collection of line-anchored review notes. */
export class ReviewNotes {
  private notes = new Map<string, ReviewNote>();
  private seq = 0;

  get count(): number {
    return this.notes.size;
  }

  /** Adds a note; returns the created note or an error message if invalid/full. */
  add(path: string, span: Span, body: string, now = Date.now()): ReviewNote | string {
    if (!path || unsafePath(path)) return "This file name has control or shell command characters: note refused";
    if (this.notes.size >= MAX_NOTES) return `At most ${MAX_NOTES} review notes can be kept at once`;
    const cleaned = cleanBody(body);
    if (!cleaned) return "Note cannot be empty";
    const id = `n${++this.seq}`;
    const note: ReviewNote = { id, path, span: normSpan(span), body: cleaned, createdAt: now };
    this.notes.set(id, note);
    return note;
  }

  /** Updates a note's text; an empty (or control-only) body deletes the note. */
  update(id: string, body: string): "updated" | "removed" | "missing" {
    const cur = this.notes.get(id);
    if (!cur) return "missing";
    const cleaned = cleanBody(body);
    if (!cleaned) {
      this.notes.delete(id);
      return "removed";
    }
    cur.body = cleaned;
    return "updated";
  }

  remove(id: string): boolean {
    return this.notes.delete(id);
  }

  clear(): number {
    const n = this.notes.size;
    this.notes.clear();
    return n;
  }

  /** Existing note covering 1-based `line` in `path` (exact span match preferred), or undefined. */
  findAt(path: string, span: Span): ReviewNote | undefined {
    const s = normSpan(span);
    const sameFile = this.forFile(path);
    return (
      sameFile.find((n) => n.span.from === s.from && n.span.to === s.to) ??
      sameFile.find((n) => s.from >= n.span.from && s.from <= n.span.to)
    );
  }

  /** All notes sorted by file path, then start line, end line and creation time. */
  list(): ReviewNote[] {
    return [...this.notes.values()].sort(
      (a, b) =>
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        a.span.from - b.span.from ||
        a.span.to - b.span.to ||
        a.createdAt - b.createdAt,
    );
  }

  forFile(path: string): ReviewNote[] {
    return this.list().filter((n) => n.path === path);
  }

  /** 0-based line indices in `path` that carry at least one note (for CodeView gutter markers). */
  noteLines(path: string): Set<number> {
    const set = new Set<number>();
    for (const n of this.notes.values()) {
      if (n.path !== path) continue;
      set.add(n.span.from - 1);
    }
    return set;
  }
}

/**
 * Formats notes as a clean Markdown review prompt with `path:line` references.
 * Unsafe paths are skipped as defense in depth.
 */
export function formatReviewNotes(notes: readonly ReviewNote[]): string {
  const safe = notes.filter((n) => n.path && !unsafePath(n.path));
  if (!safe.length) return "";
  const lines = ["Please address these review notes:", ""];
  for (const n of safe) {
    const ref = reference(n.path, n.span);
    const body = cleanBody(n.body);
    if (!body) continue;
    const parts = body.split("\n");
    lines.push(`- \`${ref}\` — ${parts[0]}`);
    for (let i = 1; i < parts.length; i++) lines.push(`  ${parts[i]}`);
  }
  return lines.length > 2 ? lines.join("\n") : "";
}

/**
 * Formats notes for pasting into a terminal, never pressing Enter:
 * - With bracketed paste enabled, preserves the readable multi-line Markdown (wrapped by TerminalView.paste
 *   in `\x1b[200~...\x1b[201~`, with ESC/C1 stripped, and no trailing newline).
 * - Without bracketed paste, collapses into one single line with no CR/LF so a plain shell cannot execute it.
 */
export function formatReviewNotesForTerminal(notes: readonly ReviewNote[], bracketedPaste: boolean): string {
  if (bracketedPaste) return formatReviewNotes(notes);
  const safe = notes.filter((n) => n.path && !unsafePath(n.path));
  if (!safe.length) return "";
  const items: string[] = [];
  for (const n of safe) {
    const ref = reference(n.path, n.span);
    const body = cleanBody(n.body).replace(/[\t\r\n]+/g, " ").replace(/ {2,}/g, " ").trim();
    if (body) items.push(`${ref}: ${body}`);
  }
  return items.length ? `Please address these review notes: ${items.join("; ")}` : "";
}
