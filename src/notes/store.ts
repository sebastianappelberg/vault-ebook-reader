// Keeps the highlights of a book in its Markdown note in the vault. docs/design.md and docs/full-design.md describe the format.
import { quoteReference } from "../shared/reference";
import { type App, type EventRef, type TAbstractFile, MarkdownView, TFile, TFolder } from "obsidian";
import type { BookInfo, BookNote, BookRef, Highlight, HighlightChange, HighlightStore, ImportedProgress, Placement, Shelf } from "../contract";
import { logError } from "../ui";
import {
  attachNote, bookOf, fillIn, insertHighlights as insertEntries, newDetachedNote, newNote, noteName, parseBookNote,
  parseNote, removeHighlight, replaceProgress, setShelfProperties, sourceOf, updateHighlight, yieldShelf,
} from "./format";

// The text formatter knows nothing about positions. Supply the same resolver as both lists.
const insertHighlights = (text: string, hash: string | null, highlights: readonly Highlight[]) =>
  insertEntries(text, hash, highlights, [], quoteReference);

const FOLDER = "Book notes";
const PLACES_PREFIX = `${FOLDER.toLowerCase()}/reading places/`;
/** How long an open editor gets to take in a change that a sync made to the file, before we write. */
const EDITOR_WAIT = 2500;

interface Note { path: string; text: string }
/** What setting a shelf did to a note. */
interface ShelfWrite { path: string; file: TFile | null; before: string; after: string }
interface SourceRef { from: string; id: string }
/** The book a note is about (attached or detached), if any, or why it couldn't be read. */
interface Known { sha256: string | null; source?: SourceRef; problem?: string }

const isNote = (file: TAbstractFile): file is TFile => file instanceof TFile && file.extension.toLowerCase() === "md";
const inFolder = (path: string) => path.toLowerCase().startsWith(FOLDER.toLowerCase() + "/") && !path.toLowerCase().startsWith(PLACES_PREFIX);
const isAt = (path: string, place: string) => path === place || path.startsWith(place + "/");
const sameSource = (a?: SourceRef, b?: SourceRef) => a?.from === b?.from && a?.id === b?.id;
const isBookNote = (entry: Known | undefined) => !!(entry?.sha256 || entry?.source);
const sourceKey = ({ source }: Highlight) => (source?.id === undefined ? null : JSON.stringify([source.from, source.id]));

/** An editor's text as Obsidian last loaded or saved it. Not in its declared interface, so it may be missing. */
type Editor = MarkdownView & { lastSavedData?: string | null };

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Finds the single minimal slice differing between two single-line strings. */
function diffSlice(before: string, after: string): { from: number; removed: string; inserted: string } {
  const min = Math.min(before.length, after.length);
  let from = 0;
  while (from < min && before.charCodeAt(from) === after.charCodeAt(from)) from++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > from && endAfter > from && before.charCodeAt(endBefore - 1) === after.charCodeAt(endAfter - 1)) {
    endBefore--;
    endAfter--;
  }
  return { from, removed: before.slice(from, endBefore), inserted: after.slice(from, endAfter) };
}

type Hunk = { start: number; end: number; lines: string[] };

const sameLines = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((line, i) => line === b[i]);

const hasBareLf = (text: string) => /(?:^|[^\r])\n/.test(text);

function boundaryScore(origin: readonly string[], start: number, end: number, first: string, last: string): number {
  let score = 0;
  if (last === "" && first !== "") score += 4;
  else if (first === "" && last !== "") score += 2;
  if (start === 0 || origin[start - 1] === "") score += 1;
  if (end === origin.length || origin[end] === "") score += 1;
  // Prefer moving whole highlight/heading blocks instead of splitting a quote/comment from its link/data footer.
  if (first.startsWith("> [!quote") || first.startsWith("## ")) score += 4;
  if (start > 0 && origin[start - 1]!.startsWith("%% ")) score += 2;
  if (end < origin.length && (origin[end]!.startsWith("> [!quote") || origin[end]!.startsWith("## "))) score += 2;
  return score;
}

/** Shifts pure insertions and deletions onto clean blank-line block boundaries without overlapping neighbours. */
function alignHunks(origin: readonly string[], hunks: readonly Hunk[]): Hunk[] {
  const aligned: Hunk[] = [];
  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx]!;
    const minPos = idx > 0 ? aligned[idx - 1]!.end : 0;
    const maxPos = idx + 1 < hunks.length ? hunks[idx + 1]!.start : origin.length;
    if (hunk.start === hunk.end && hunk.lines.length > 0) {
      let s = hunk.start;
      const lines = [...hunk.lines];
      while (s > minPos && origin[s - 1] === lines[lines.length - 1]) {
        lines.unshift(lines.pop()!);
        s--;
      }
      let bestS = s;
      let bestLines = [...lines];
      let bestScore = boundaryScore(origin, s, s, lines[0]!, lines[lines.length - 1]!);
      while (s < maxPos && origin[s] === lines[0]) {
        lines.push(lines.shift()!);
        s++;
        const score = boundaryScore(origin, s, s, lines[0]!, lines[lines.length - 1]!);
        if (score > bestScore || (score === bestScore && s === hunk.start)) {
          bestScore = score;
          bestS = s;
          bestLines = [...lines];
        }
      }
      aligned.push({ start: bestS, end: bestS, lines: bestLines });
    } else if (hunk.lines.length === 0 && hunk.start < hunk.end) {
      let { start, end } = hunk;
      while (start > minPos && origin[start - 1] === origin[end - 1]) {
        start--;
        end--;
      }
      let bestStart = start;
      let bestEnd = end;
      let bestScore = boundaryScore(origin, start, end, origin[start]!, origin[end - 1]!);
      while (end < maxPos && origin[start] === origin[end]) {
        start++;
        end++;
        const score = boundaryScore(origin, start, end, origin[start]!, origin[end - 1]!);
        if (score > bestScore || (score === bestScore && start === hunk.start)) {
          bestScore = score;
          bestStart = start;
          bestEnd = end;
        }
      }
      aligned.push({ start: bestStart, end: bestEnd, lines: [] });
    } else {
      aligned.push(hunk);
    }
  }
  return aligned;
}

/** Computes sorted, non-overlapping line hunks transforming `from` into `to` using Myers diff. */
function diffHunks(from: readonly string[], to: readonly string[]): Hunk[] {
  let head = 0;
  while (head < from.length && head < to.length && from[head] === to[head]) head++;
  let tail = 0;
  while (
    tail < from.length - head
    && tail < to.length - head
    && from[from.length - 1 - tail] === to[to.length - 1 - tail]
  ) tail++;
  const a = from.slice(head, from.length - tail);
  const b = to.slice(head, to.length - tail);
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return alignHunks(from, [{ start: head, end: head + n, lines: b }]);

  const max = Math.min(n + m, 2000);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  if (found < 0) return alignHunks(from, [{ start: head, end: head + n, lines: b }]);

  const ops: { kind: "eq" | "ins" | "del"; line?: string }[] = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 1; d--) {
    const prev = trace[d - 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && prev[k - 1 + (d - 1)]! < prev[k + 1 + (d - 1)]!) ? k + 1 : k - 1;
    const prevX = prev[prevK + (d - 1)]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ kind: "eq" });
      x--;
      y--;
    }
    if (x === prevX) ops.push({ kind: "ins", line: b[prevY]! });
    else ops.push({ kind: "del" });
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ kind: "eq" });
    x--;
    y--;
  }
  ops.reverse();

  const hunks: Hunk[] = [];
  let pos = head;
  let current: Hunk | null = null;
  for (const op of ops) {
    if (op.kind === "eq") {
      if (current) { hunks.push(current); current = null; }
      pos++;
    } else {
      if (!current) current = { start: pos, end: pos, lines: [] };
      if (op.kind === "del") {
        current.end++;
        pos++;
      } else {
        current.lines.push(op.line!);
      }
    }
  }
  if (current) hunks.push(current);
  return alignHunks(from, hunks);
}

function lineSim(a: string, b: string): number {
  const min = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < min && a.charCodeAt(pre) === b.charCodeAt(pre)) pre++;
  let suf = 0;
  while (suf < min - pre && a.charCodeAt(a.length - 1 - suf) === b.charCodeAt(b.length - 1 - suf)) suf++;
  return pre + suf;
}

function slideInsertionLeft(origin: readonly string[], hunk: Hunk, target: number, minPos: number): Hunk | null {
  if (hunk.start !== hunk.end || hunk.start <= target || target < minPos) return null;
  let s = hunk.start;
  const lines = [...hunk.lines];
  while (s > target && origin[s - 1] === lines[lines.length - 1]) {
    lines.unshift(lines.pop()!);
    s--;
  }
  return s === target ? { start: s, end: s, lines } : null;
}

function slideInsertionRight(origin: readonly string[], hunk: Hunk, target: number, maxPos: number): Hunk | null {
  if (hunk.start !== hunk.end || hunk.start >= target || target > maxPos) return null;
  let s = hunk.start;
  const lines = [...hunk.lines];
  while (s < target && origin[s] === lines[0]) {
    lines.push(lines.shift()!);
    s++;
  }
  return s === target ? { start: s, end: s, lines } : null;
}

function slideDeletionLeft(origin: readonly string[], hunk: Hunk, maxEnd: number, minPos: number): Hunk | null {
  if (hunk.lines.length !== 0 || hunk.start >= hunk.end || hunk.end <= maxEnd) return null;
  let { start, end } = hunk;
  while (end > maxEnd && start > minPos && origin[start - 1] === origin[end - 1]) {
    start--;
    end--;
  }
  return end <= maxEnd ? { start, end, lines: [] } : null;
}

function slideDeletionRight(origin: readonly string[], hunk: Hunk, minStart: number, maxEnd: number): Hunk | null {
  if (hunk.lines.length !== 0 || hunk.start >= hunk.end || hunk.start >= minStart) return null;
  let { start, end } = hunk;
  while (start < minStart && end < maxEnd && origin[start] === origin[end]) {
    start++;
    end++;
  }
  return start >= minStart ? { start, end, lines: [] } : null;
}

function applyClusterLines(origin: readonly string[], start: number, end: number, hunks: readonly Hunk[]): string[] {
  const out: string[] = [];
  let pos = start;
  for (const hunk of hunks) {
    if (hunk.start > pos) out.push(...origin.slice(pos, hunk.start));
    if (hunk.lines.length) out.push(...hunk.lines);
    pos = hunk.end;
  }
  if (pos < end) out.push(...origin.slice(pos, end));
  return out;
}

/** Merges two non-overlapping edits on a single line without crossing line boundaries. */
function mergeSingleLine(origin: string, left: string, right: string): string {
  if (right === origin) return left;
  if (left === origin) return right;
  if (left === right || origin === "" || left === "") return left;
  const l = diffSlice(origin, left);
  const r = diffSlice(origin, right);
  if (l.from === r.from && l.removed.length === 0 && r.removed.length === 0) return left;
  if (r.from + r.removed.length <= l.from) {
    return origin.slice(0, r.from) + r.inserted + origin.slice(r.from + r.removed.length, l.from) + l.inserted + origin.slice(l.from + l.removed.length);
  }
  if (l.from + l.removed.length <= r.from) {
    return origin.slice(0, l.from) + l.inserted + origin.slice(l.from + l.removed.length, r.from) + r.inserted + origin.slice(r.from + r.removed.length);
  }
  return left;
}

/** Resolves an overlapping line cluster where `origin` is `next`, `cL` is rollback (`base`), and `cR` is user text (`now`). */
function mergeConflictCluster(origin: readonly string[], cStart: number, cEnd: number, cL: readonly Hunk[], cR: readonly Hunk[]): string[] {
  if (cL.every(h => h.start === h.end) && cR.length === 1) {
    const r = cR[0]!;
    const out: string[] = [];
    let prevSplit = 0;
    const sameLen = r.lines.length === r.end - r.start;
    for (const ins of cL) {
      let splitIdx: number;
      if (sameLen) {
        splitIdx = ins.start - r.start;
      } else {
        const ideal = Math.min(Math.max(prevSplit, ins.start - r.start), r.lines.length);
        splitIdx = ideal;
        let bestScore = -1;
        for (let s = prevSplit; s <= r.lines.length; s++) {
          let score = 0;
          if (s > prevSplit && ins.start > r.start) score += lineSim(origin[ins.start - 1]!, r.lines[s - 1]!);
          if (s < r.lines.length && ins.start < r.end) score += lineSim(origin[ins.start]!, r.lines[s]!);
          if (score > bestScore || (score === bestScore && Math.abs(s - ideal) < Math.abs(splitIdx - ideal))) {
            bestScore = score;
            splitIdx = s;
          }
        }
      }
      if (splitIdx > prevSplit) out.push(...r.lines.slice(prevSplit, splitIdx));
      out.push(...ins.lines);
      prevSplit = splitIdx;
    }
    if (prevSplit < r.lines.length) out.push(...r.lines.slice(prevSplit));
    return out;
  }
  const leftLines = applyClusterLines(origin, cStart, cEnd, cL);
  const rightLines = applyClusterLines(origin, cStart, cEnd, cR);
  if (sameLines(leftLines, rightLines)) return leftLines;
  if (cEnd - cStart === 1 && leftLines.length === 1 && rightLines.length === 1) {
    return [mergeSingleLine(origin[cStart]!, leftLines[0]!, rightLines[0]!)];
  }
  return leftLines;
}

function mergeHunks(origin: readonly string[], leftIn: readonly Hunk[], rightIn: readonly Hunk[]): string[] {
  const leftHunks = [...leftIn];
  const rightHunks = [...rightIn];
  const out: string[] = [];
  let pos = 0;
  let li = 0;
  let ri = 0;
  while (li < leftHunks.length || ri < rightHunks.length) {
    let L = leftHunks[li];
    let R = rightHunks[ri];
    if (L && R && L.start < R.end && R.start < L.end) {
      const nextL = leftHunks[li + 1]?.start ?? origin.length;
      const nextR = rightHunks[ri + 1]?.start ?? origin.length;
      let slid: Hunk | null = null;
      if (L.start === L.end) {
        slid = slideInsertionLeft(origin, L, R.start, pos) ?? slideInsertionRight(origin, L, R.end, nextL);
        if (slid) L = leftHunks[li] = slid;
      } else if (L.lines.length === 0) {
        slid = slideDeletionLeft(origin, L, R.start, pos) ?? slideDeletionRight(origin, L, R.end, nextL);
        if (slid) L = leftHunks[li] = slid;
      }
      if (!slid) {
        if (R.start === R.end) {
          slid = slideInsertionLeft(origin, R, L.start, pos) ?? slideInsertionRight(origin, R, L.end, nextR);
          if (slid) R = rightHunks[ri] = slid;
        } else if (R.lines.length === 0) {
          slid = slideDeletionLeft(origin, R, L.start, pos) ?? slideDeletionRight(origin, R, L.end, nextR);
          if (slid) R = rightHunks[ri] = slid;
        }
      }
    }
    const bothInsertAtSame = !!(L && R && L.start === L.end && R.start === R.end && L.start === R.start);
    if (L && (!R || (L.end <= R.start && !bothInsertAtSame))) {
      if (L.start > pos) out.push(...origin.slice(pos, L.start));
      if (L.lines.length) out.push(...L.lines);
      pos = L.end;
      li++;
    } else if (R && (!L || (R.end <= L.start && !bothInsertAtSame))) {
      if (R.start > pos) out.push(...origin.slice(pos, R.start));
      if (R.lines.length) out.push(...R.lines);
      pos = R.end;
      ri++;
    } else if (bothInsertAtSame && L && R) {
      if (L.start > pos) out.push(...origin.slice(pos, L.start));
      if (sameLines(L.lines, R.lines)) out.push(...L.lines);
      else out.push(...L.lines, ...R.lines);
      pos = L.start;
      li++;
      ri++;
    } else if (L && R) {
      const cStart = Math.min(L.start, R.start);
      let cEnd = Math.max(L.end, R.end);
      const cL: Hunk[] = [L];
      const cR: Hunk[] = [R];
      li++;
      ri++;
      for (;;) {
        const nextL = leftHunks[li];
        const nextR = rightHunks[ri];
        if (nextL && nextL.start < cEnd) {
          cL.push(nextL);
          if (nextL.end > cEnd) cEnd = nextL.end;
          li++;
        } else if (nextR && nextR.start < cEnd) {
          cR.push(nextR);
          if (nextR.end > cEnd) cEnd = nextR.end;
          ri++;
        } else {
          break;
        }
      }
      if (cStart > pos) out.push(...origin.slice(pos, cStart));
      out.push(...mergeConflictCluster(origin, cStart, cEnd, cL, cR));
      pos = cEnd;
    }
  }
  if (pos < origin.length) out.push(...origin.slice(pos));
  return out;
}

/** Reverts a failed speculative edit (`base` -> `next`) while preserving concurrent user edits in `now`. */
export function revertEdit(base: string, next: string, now: string): string {
  if (now === next) return base;
  if (base === next) return now;
  const eol = (base.includes("\r\n") || next.includes("\r\n") || now.includes("\r\n")) && !hasBareLf(base) && !hasBareLf(next) && !hasBareLf(now) ? "\r\n" : "\n";
  const origin = next.split(eol);
  return mergeHunks(origin, diffHunks(origin, base.split(eol)), diffHunks(origin, now.split(eol))).join(eol);
}

/** Filters `batch` to highlights whose id and `source` aren't already in `existingNotes` or earlier in `batch`. */
function filterNew(existingNotes: Note[], batch: readonly Highlight[]): Highlight[] {
  const seenIds = new Set<string>();
  const seenSources = new Set<string>();
  for (const { text } of existingNotes) {
    for (const { highlight } of parseNote(text).entries) {
      seenIds.add(highlight.id);
      const key = sourceKey(highlight);
      if (key !== null) seenSources.add(key);
    }
  }
  const fresh: Highlight[] = [];
  for (const highlight of batch) {
    if (seenIds.has(highlight.id)) continue;
    const key = sourceKey(highlight);
    if (key !== null && seenSources.has(key)) continue;
    seenIds.add(highlight.id);
    if (key !== null) seenSources.add(key);
    fresh.push(highlight);
  }
  return fresh;
}

/** `register` keeps an event's handler until the plugin is unloaded. */
export function createStore(app: App, register: (event: EventRef) => void): HighlightStore {
  const { vault, metadataCache, workspace } = app;
  /** Every note of the vault, by its path, as far as the search has come. */
  const known = new Map<string, Known>();
  /** The latest reading of each note that is being read, and whether Obsidian has reported a change of it. */
  const reading = new Map<string, { job: Promise<unknown>; changed: boolean }>();
  const listeners = new Map<string, Set<() => void>>();
  const anyListeners = new Set<() => void>();
  /** The one search of the session: `likely` is done once the notes are read that seem to be about a book. */
  let search: { likely: Promise<void>; all: Promise<void> } | undefined;
  /** False once a book's note isn't where it was: Obsidian may not have reported yet where it is now. */
  let complete = true;
  /** The search of the disk that follows, while it runs. */
  let again: Promise<void> | undefined;
  /** Whether `likely` is done. Until then nobody has loaded anything, so there is nothing to tell. */
  let ready = false;
  /** Counts the changes of notes that are about a book, or that can't be read. */
  let changes = 0;
  let writing: Promise<unknown> = Promise.resolve();

  // ---- Which note is about which book

  const exists = (path: string) => vault.adapter.exists(path);

  /** Runs a job on a file. Undefined if the file is gone; any other failure is passed on. */
  async function unlessGone<T>(path: string, job: () => Promise<T>): Promise<T | undefined> {
    try {
      return await job();
    } catch (error) {
      if (await exists(path)) throw error;
      return undefined;
    }
  }

  /** Undefined if there is no such file. */
  const read = (path: string) => unlessGone(path, () => vault.adapter.read(path));

  const fire = (sha256: string | null | undefined) => {
    if (ready) for (const listener of [...(sha256 && listeners.get(sha256)) || []]) listener();
  };

  const fireAny = () => {
    if (ready) for (const listener of [...anyListeners]) listener();
  };

  /** Remembers what a note is about, or forgets it, and tells the listeners if that or its text has changed. */
  function remember(path: string, now: Known | undefined, changed: boolean) {
    const before = known.get(path);
    if (now) known.set(path, now);
    else known.delete(path);
    const shaChanged = before?.sha256 !== now?.sha256;
    const sourceChanged = !sameSource(before?.source, now?.source);
    const problemToggled = !before?.problem !== !now?.problem;
    if (before?.sha256 ? shaChanged : before?.source ? sourceChanged : before?.problem && !now) complete = false;
    const differs = changed || problemToggled || shaChanged || sourceChanged;
    if (differs && (isBookNote(before) || isBookNote(now) || before?.problem || now?.problem)) changes++;
    if (problemToggled) {
      for (const sha256 of [...listeners.keys()]) fire(sha256); // it can be about any book
      fireAny();
    } else if (changed || shaChanged || sourceChanged) {
      for (const sha256 of new Set([before?.sha256, now?.sha256])) fire(sha256);
      if (isBookNote(before) || isBookNote(now)) fireAny();
    }
  }

  /** Reads a note, and remembers which book it is about. Undefined if it is gone. */
  function look(path: string, changed = false): Promise<Known & Partial<Note> | undefined> {
    const latest = { job: Promise.resolve() as Promise<unknown>, changed: changed || !!reading.get(path)?.changed };
    reading.set(path, latest);
    const job = (async () => {
      let text: string | undefined;
      let now: Known | undefined;
      try {
        text = await read(path);
        if (text !== undefined) {
          const sha256 = bookOf(text);
          const source = sourceOf(text);
          now = { sha256, ...source ? { source } : {} };
        }
      } catch (error) {
        now = { sha256: null, problem: `${path} can't be read: ${reason(error)}` };
      }
      if (reading.get(path) === latest) { // or it is being read again, as it has changed since
        reading.delete(path);
        remember(path, now, latest.changed);
      }
      return now && { ...now, text };
    })();
    latest.job = job;
    return job;
  }

  /** Reads the notes of a list. One that is gone by now may have been a book's, too. */
  async function lookAt(paths: string[]) {
    for (let i = 0; i < paths.length; i += 20) {
      const found = await Promise.all(paths.slice(i, i + 20).map(path => look(path)));
      if (!found.every(Boolean)) complete = false;
    }
  }

  /** Starts the search, the first time a book is opened. */
  function start() {
    if (search) return search;
    const isLikely = (file: TFile) => {
      if (inFolder(file.path)) return true;
      const frontmatter = metadataCache.getFileCache(file)?.frontmatter;
      return !!(frontmatter?.["book-sha256"] || frontmatter?.["readera-id"]);
    };
    const files = vault.getMarkdownFiles();
    const first = new Set(files.filter(isLikely).map(file => file.path));
    const likely = lookAt([...first]).then(() => { ready = true; });
    search = { likely, all: likely.then(() => lookAt(files.map(file => file.path).filter(path => !first.has(path)))) };

    const onContent = (file: TAbstractFile) => { if (isNote(file)) void look(file.path, true); };
    const forget = (place: string) => {
      for (const path of [...known.keys()]) if (isAt(path, place)) remember(path, undefined, true);
    };
    register(vault.on("create", onContent));
    register(vault.on("modify", onContent));
    register(vault.on("delete", file => forget(file.path)));
    register(vault.on("rename", (file, oldPath) => {
      const moved = [...known].filter(([path]) => isAt(path, oldPath));
      forget(oldPath);
      for (const [path, entry] of moved) {
        const now = file.path + path.slice(oldPath.length);
        if (/\.md$/i.test(now)) remember(now, entry, true);
      }
      if (file instanceof TFolder) vault.getMarkdownFiles().filter(({ path }) => isAt(path, file.path)).forEach(onContent);
      else onContent(file);
    }));
    return search;
  }

  /**
   * Resolves once every note of the vault is known, and every change that Obsidian has reported.
   * A reading that is under way can show that a note is missing, so `complete` counts only after all of them.
   */
  async function searched(): Promise<void> {
    await start().all;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt > 1) await sleep(50 * attempt); // a sync may bring many notes
      await Promise.all([...reading.values()].map(({ job }) => job));
      if (reading.size) continue; // more has changed meanwhile
      if (complete && !again) return;
      await (again ??= searchDisk().finally(() => { again = undefined; }));
    }
    throw new Error("the vault's notes keep changing");
  }

  /** Reads every note that is on the disk now, whatever Obsidian knows of. */
  async function searchDisk(): Promise<void> {
    complete = true; // unless something goes missing from here on
    try {
      const paths: string[] = [];
      const folders = [vault.getRoot().path];
      const visible = (path: string) => !path.replace(/^.*\//, "").startsWith("."); // the others aren't part of the vault
      for (let folder; (folder = folders.pop()) !== undefined;) {
        const place = folder;
        const found = await unlessGone(place, () => vault.adapter.list(place))
          .catch(error => { throw new Error(`the folder ${place} can't be read: ${reason(error)}`, { cause: error }); });
        if (!found) complete = false;
        paths.push(...found?.files.filter(path => visible(path) && /\.md$/i.test(path)) ?? []);
        folders.push(...found?.folders.filter(visible) ?? []);
      }
      await lookAt(paths);
    } catch (error) {
      complete = false;
      throw error;
    }
  }

  /** The notes known to be the book's as they are now, always in the same order, and why any note couldn't be read. */
  async function notesOf(sha256: string): Promise<{ notes: Note[]; problems: string[] }> {
    await start().likely;
    const paths = [...known].filter(([, entry]) => entry.problem || entry.sha256 === sha256).map(([path]) => path).sort();
    const found = await Promise.all(paths.map(async path => ({ path, ...await look(path) })));
    return {
      notes: found.flatMap(({ path, text, sha256: book }) => (text !== undefined && book === sha256 ? [{ path, text }] : [])),
      problems: found.flatMap(({ problem }) => problem ?? []),
    };
  }

  /** The notes matching an import source (detached or already attached), always in the same order. */
  async function notesOfSource(source: SourceRef): Promise<{ notes: Note[]; problems: string[] }> {
    await start().all;
    const paths = [...known].filter(([, entry]) => entry.problem || sameSource(entry.source, source)).map(([path]) => path).sort();
    const found = await Promise.all(paths.map(async path => ({ path, ...await look(path) })));
    return {
      notes: found.flatMap(({ path, text, source: foundSource }) => (text !== undefined && sameSource(foundSource, source) ? [{ path, text }] : [])),
      problems: found.flatMap(({ problem }) => problem ?? []),
    };
  }

  // ---- Open editors

  /** Every open editor of a note. */
  function editors(): Editor[] {
    const editors: Editor[] = [];
    workspace.iterateAllLeaves(({ view }) => { if (view instanceof MarkdownView && view.file) editors.push(view); });
    return editors;
  }

  const openEditorsMatching = (matches: (text: string) => boolean, skipPath?: string, skipText?: string): Note[] =>
    editors()
      .map(editor => ({ path: editor.file!.path, text: editor.getViewData() }))
      .filter(({ path, text }) =>
        !(path === skipPath && (text === skipText || "\ufeff" + text === skipText)) && matches(text));

  /** The open editors of a note that hold something not saved yet. */
  const unsavedEditors = (path: string) => editors().filter(editor =>
    editor.file!.path === path && typeof editor.lastSavedData === "string" && editor.getViewData() !== editor.lastSavedData);

  /** Waits while an editor of the note is about to take in what a sync has changed. */
  async function settle(path: string): Promise<void> {
    for (const end = Date.now() + EDITOR_WAIT; Date.now() < end; await sleep(50)) {
      const unsaved = unsavedEditors(path);
      if (!unsaved.length) return;
      const text = await read(path);
      if (unsaved.some(editor => editor.lastSavedData === text)) return;
    }
  }

  /**
   * Changes a note, starting from its latest text. `edit` returns null if the note isn't the right one any more.
   * Only true says that the note now is as `edit` wanted it. Otherwise nothing has changed, as when the note was
   * moved before Obsidian could write it.
   *
   * What was just typed in an open editor is saved along with the change. Otherwise Obsidian merges the
   * change into the editor's text afterwards, which can lose one of them when both are in the same place.
   * Having the editor save first would overwrite a sync that arrives at that moment. So both happen in one
   * step, and only if the editor started from what is in the file.
   */
  async function change(path: string, edit: (text: string) => string | null): Promise<boolean> {
    let done = false;
    let changedDisk = false;
    type SavedEditor = {
      editor: Editor;
      file: TFile | null;
      beforeSaved: string | null | undefined;
      expectedSaved: string;
      base: string;
      next: string;
      updated: boolean;
    };
    const saved: SavedEditor[] = [];
    const apply = (disk: string) => {
      const mark = disk.startsWith("\ufeff") ? "\ufeff" : ""; // which Obsidian keeps from its editors
      const matching = editors().filter(editor =>
        editor.file!.path === path && typeof editor.lastSavedData === "string" && mark + editor.lastSavedData === disk);
      const unsaved = matching.filter(editor => editor.getViewData() !== editor.lastSavedData);
      const typed = unsaved[0]?.getViewData();
      const diskText = mark ? disk.slice(1) : disk;
      const base = typed ?? diskText;
      const current = mark + base;
      const result = edit(current);
      done = result !== null;
      if (result === null || result === current) return disk;
      changedDisk = true;
      const next = mark && result.startsWith(mark) ? result.slice(1) : result;
      // Update matching open editors synchronously so Obsidian's modify reload skips its 3-way diff merge,
      // which can silently drop characters typed during the write when a highlight block is over ~500 chars.
      for (const editor of matching) {
        if (editor.getViewData() !== base) continue;
        const beforeSaved = editor.lastSavedData;
        const beforeData = editor.data;
        if (typeof editor.setViewData === "function") {
          try {
            editor.data = next;
            editor.setViewData(next, false);
          } catch (error) {
            editor.data = beforeData;
            throw error;
          }
          editor.lastSavedData = next;
          saved.push({ editor, file: editor.file, beforeSaved, expectedSaved: next, base, next, updated: true });
        } else if (typed !== undefined) {
          saved.push({ editor, file: editor.file, beforeSaved, expectedSaved: typed, base, next, updated: false });
          editor.lastSavedData = typed;
        }
      }
      return result;
    };
    try {
      const file = vault.getFileByPath(path); // null if Obsidian hasn't noticed the file yet
      const written = await unlessGone(path, async () => {
        await (file ? vault.process(file, apply) : vault.adapter.process(path, apply));
        return true;
      });
      done &&= !!written;
      if (done && changedDisk && !file) void look(path, true);
      return done;
    } catch (error) {
      done = false;
      throw error;
    } finally {
      if (!done) {
        for (const { editor, file, beforeSaved, expectedSaved, base, next, updated } of saved) {
          try {
            // Keep `editor.file === file` (not `file.path === path`) so an in-place rename during a failed write still rolls back.
            if (!file || editor.file !== file || editor.lastSavedData !== expectedSaved) continue;
            if (updated) {
              const reverted = revertEdit(base, next, editor.getViewData());
              const prevData = editor.data;
              try {
                editor.data = reverted;
                editor.setViewData(reverted, false);
              } catch (error) {
                editor.data = prevData;
                throw error;
              }
            }
            editor.lastSavedData = beforeSaved;
          } catch (error) {
            logError("restoring an open note after a failed save", error);
          }
        }
      }
    }
  }

  // ---- Adding, updating, removing, shelves and detached notes

  /** One at a time, for all books: two first highlights mustn't create two notes. */
  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    const result = writing.then(job);
    writing = result.catch(() => {});
    return result;
  }

  /** Creates a new note file in `Book notes/`. False if a matching or unreadable note appeared while preparing. */
  async function createFile(
    nameRef: BookRef,
    text: string | (() => string | null),
    matches: (entry: Known) => boolean,
    initial: Known,
    failOnCreateError = false,
  ): Promise<{ path: string; file: TFile | null } | false> {
    // The folder as it is called in this vault: it may have been created with other capitals.
    const parent = vault.getRoot().children.find(child => child instanceof TFolder && child.name.toLowerCase() === FOLDER.toLowerCase())?.path ?? FOLDER;
    if (!await exists(parent)) {
      await vault.createFolder(parent).catch(async error => { if (!await exists(parent)) throw error; });
    }
    const name = noteName(nameRef);
    for (let n = 1, failures = 0;;) {
      const wanted = `${parent}/${name}${n > 1 ? ` ${n}` : ""}.md`;
      // Names that differ only in capitals are the same on some devices.
      const path = vault.getMarkdownFiles().find(file => file.path.toLowerCase() === wanted.toLowerCase())?.path ?? wanted;
      const there = await look(path);
      // Whatever its name, a note can have arrived since we looked. Nothing can between this and creating.
      if (reading.size || !complete || [...known.values()].some(entry => entry.problem || matches(entry))) return false;
      if (there) { n++; continue; } // empty or not
      const content = typeof text === "function" ? text() : text;
      if (content === null) return false;
      let file: TFile | null;
      try {
        file = await vault.create(wanted, content);
      } catch (error) {
        // A failed create cannot prove who owns the file, even if its contents match.
        if (failOnCreateError || ++failures === 3 || !await exists(wanted)) throw error;
        continue;
      }
      known.set(file?.path ?? wanted, initial);
      return { path: wanted, file };
    }
  }

  async function addNow(book: BookRef, highlight: Highlight): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      let { notes: [note], problems } = await notesOf(book.sha256);
      if (!note) {
        await searched();
        ({ notes: [note], problems } = await notesOf(book.sha256));
      }
      // One of these may be the book's note, and there mustn't be a second one.
      if (!note && problems.length) throw new Error(problems[0]);
      if (!note) {
        const text = insertHighlights(newNote(book), book.sha256, [highlight]);
        if (await createFile(book, text, entry => entry.sha256 === book.sha256, { sha256: book.sha256 })) return;
        continue;
      }
      await settle(note.path);
      const added = await change(note.path, text => {
        if (bookOf(text) !== book.sha256) return null; // it has changed since we looked
        if (parseNote(text).entries.some(entry => entry.highlight.id === highlight.id)) return text;
        return insertHighlights(text, book.sha256, [highlight]);
      });
      if (added) return;
    }
    throw new Error("the book's note keeps changing");
  }

  async function addManyNow(book: BookRef, highlights: readonly Highlight[]): Promise<string[]> {
    if (!highlights.length) return [];
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      await searched();
      for (const [path, entry] of [...known]) if (entry.sha256 === book.sha256) await settle(path);
      const seen = changes;
      const isStale = () => reading.size > 0 || !complete || changes !== seen;
      const { notes, problems } = await notesOf(book.sha256);
      if (isStale()) continue;
      if (problems.length) throw new Error(problems[0]);
      if (!notes.length) {
        const open = openEditorsMatching(t => bookOf(t) === book.sha256);
        if (open.length) {
          if (!filterNew(open, highlights).length) return [];
          const path = open[0]!.path;
          await settle(path);
          let addedIds: string[] = [];
          const ok = await change(path, text => {
            if (isStale() || bookOf(text) !== book.sha256) return null;
            const others = openEditorsMatching(t => bookOf(t) === book.sha256, path, text);
            const fresh = filterNew([{ path, text }, ...others], highlights);
            addedIds = fresh.map(({ id }) => id);
            if (!fresh.length) return text;
            return insertHighlights(text, book.sha256, fresh);
          });
          if (ok) {
            await look(path, true);
            return addedIds;
          }
          continue;
        }
        const fresh = filterNew([], highlights);
        if (!fresh.length) return [];
        const body = insertHighlights(newNote(book), book.sha256, fresh);
        if (await createFile(
          book,
          () => (isStale() || openEditorsMatching(t => bookOf(t) === book.sha256).length ? null : body),
          entry => entry.sha256 === book.sha256,
          { sha256: book.sha256 },
        )) {
          return fresh.map(({ id }) => id);
        }
        continue;
      }
      const note = notes[0]!;
      let addedIds: string[] = [];
      const ok = await change(note.path, text => {
        if (isStale() || bookOf(text) !== book.sha256) return null;
        const open = openEditorsMatching(t => bookOf(t) === book.sha256, note.path, text);
        const fresh = filterNew([...notes.filter(other => other.path !== note.path), { path: note.path, text }, ...open], highlights);
        addedIds = fresh.map(({ id }) => id);
        if (!fresh.length) return text;
        return insertHighlights(text, book.sha256, fresh);
      });
      if (ok) return addedIds;
    }
    throw new Error("the book's note keeps changing");
  }

  /** Removes a highlight, but only if it still reads as it was shown, and its id is nowhere else in the book's notes, in the files and in open editors. */
  async function removeNow({ sha256 }: BookRef, shown: Highlight): Promise<void> {
    const { id } = shown;
    const refuse = (paths: string[]) =>
      new Error(`its id is there more than once, in ${paths.sort().join(" and ")}. Delete the other copies of it, or links to it, by hand`);
    /** The only note with the id, if any. */
    const find = (notes: Note[]): string | undefined => {
      const open = editors().map(editor => ({ path: editor.file!.path, text: editor.getViewData() }));
      const holding = [...notes, ...open].filter(({ text }) => text.includes(id) && bookOf(text) === sha256);
      const paths = [...new Set(holding.map(({ path }) => path))];
      if (paths.length > 1 || holding.some(({ text }) => removeHighlight(text, sha256, shown) === null)) throw refuse(paths);
      return paths[0];
    };
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      await searched();
      for (const [path, entry] of [...known]) if (entry.sha256 === sha256) await settle(path);
      const seen = changes;
      /** Whether anything has changed since: another note may have a copy by now, or this one may be elsewhere. */
      const isStale = () => reading.size > 0 || !complete || changes !== seen;
      const { notes, problems } = await notesOf(sha256);
      if (isStale()) continue;
      if (problems.length) throw new Error(problems[0]); // it may have it too
      const path = find(notes);
      if (path === undefined) return; // it is nowhere
      const removed = await change(path, text => {
        if (isStale() || bookOf(text) !== sha256 || !text.includes(id)) return null;
        find([...notes.filter(note => note.path !== path), { path, text }]);
        return removeHighlight(text, sha256, shown);
      });
      if (removed) return;
    }
    throw new Error("the book's notes keep changing");
  }

  /** Updates a highlight in place, only if it still reads as `shown` and its id is nowhere else. */
  async function updateNow({ sha256 }: BookRef, shown: Highlight, changeSpec: HighlightChange): Promise<void> {
    const { id } = shown;
    const refuse = (paths: string[]) =>
      new Error(`its id is there more than once, in ${paths.sort().join(" and ")}. Delete the other copies of it, or links to it, by hand`);
    const find = (notes: Note[]): string => {
      const open = editors().map(editor => ({ path: editor.file!.path, text: editor.getViewData() }));
      const holding = [...notes, ...open].filter(({ text }) => text.includes(id) && bookOf(text) === sha256);
      const paths = [...new Set(holding.map(({ path }) => path))];
      if (!paths.length) throw new Error("the highlight isn't in the note any more");
      if (paths.length > 1 || holding.some(({ text }) => updateHighlight(text, sha256, shown, changeSpec, quoteReference) === null)) throw refuse(paths);
      return paths[0]!;
    };
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      await searched();
      for (const [path, entry] of [...known]) if (entry.sha256 === sha256) await settle(path);
      const seen = changes;
      const isStale = () => reading.size > 0 || !complete || changes !== seen;
      const { notes, problems } = await notesOf(sha256);
      if (isStale()) continue;
      if (problems.length) throw new Error(problems[0]);
      const path = find(notes);
      const updated = await change(path, text => {
        if (isStale() || bookOf(text) !== sha256 || !text.includes(id)) return null;
        find([...notes.filter(note => note.path !== path), { path, text }]);
        return updateHighlight(text, sha256, shown, changeSpec, quoteReference);
      });
      if (updated) return;
    }
    throw new Error("the book's notes keep changing");
  }

  type ShelfChange = { shelf?: Shelf | null; favorite?: boolean; onOpen?: boolean };
  const shelfProtected = Symbol("shelf protected");
  function checkOpeningShelf(text: string, alreadyWritten = false) {
    const { shelf, own } = parseBookNote("", text);
    // Once we wrote this note, any other shelf (including none) is a later choice.
    const expected = alreadyWritten ? shelf === "reading-now" : shelf === null || shelf === "to-read";
    if (!expected || own?.includes("status")) throw shelfProtected;
    return shelf;
  }

  /**
   * Changes the shelves in all notes of the book, or in none if one of them can't be written.
   *
   * If the app is closed between two notes they may differ, as docs/full-design.md allows. Choosing again brings
   * them back in line.
   */
  async function setShelfNow(book: BookRef, shelfChange: ShelfChange): Promise<void> {
    const written: ShelfWrite[] = [];
    try {
      await writeShelf(book, shelfChange, written);
    } catch (error) {
      let rollbackError: unknown;
      for (const { path, file, before, after } of written.reverse()) {
        // The file follows a rename. Never restore a snapshot over later edits.
        const currentPath = file?.path ?? path;
        try {
          const restored = await change(currentPath, text => {
            if (text === after) return before;
            if (!shelfChange.onOpen) return null;
            // As in verification, a replacement at this path must still be this
            // book and carry our shelf. Keep all other changes in the replacement.
            if (bookOf(text) !== book.sha256) return text;
            const current = parseBookNote("", text);
            if (current.shelf !== "reading-now" || current.own?.includes("status")) return text;
            return setShelfProperties(text, { shelf: parseBookNote("", before).shelf });
          });
          if (shelfChange.onOpen) {
            const saved = await read(file?.path ?? path);
            if (saved !== undefined && bookOf(saved) === book.sha256 &&
                (!restored || parseBookNote("", saved).shelf === "reading-now")) {
              throw new Error("the automatic shelf change couldn't be undone");
            }
          }
        } catch (failure) {
          logError("a shelf can't be put back", failure);
          rollbackError ??= failure;
        }
      }
      if (error !== shelfProtected) throw error;
      if (rollbackError !== undefined) throw rollbackError;
    }
  }

  /** Notes in `written` what it does to each note, also if writing that note then fails. */
  async function writeShelf(
    book: BookRef,
    shelfChange: ShelfChange,
    written: ShelfWrite[],
  ): Promise<void> {
    if (shelfChange.shelf === undefined && shelfChange.favorite === undefined) return;
    const effectiveText = (path: string, disk: string) => {
      const mark = disk.startsWith("\ufeff") ? "\ufeff" : "";
      const unsaved = unsavedEditors(path).filter(editor => mark + editor.lastSavedData === disk);
      const typed = unsaved[0]?.getViewData();
      return typed === undefined ? disk : mark + typed;
    };
    let neutral: TFile | undefined;
    // A previous write by this operation is no reason to stop when rechecking the other notes.
    const check = (path: string, text: string) => {
      // A sync may save a manual reset by replacing the file at its current path.
      const updated = written.some(w => (w.file?.path ?? w.path) === path);
      const shelf = checkOpeningShelf(text, updated);
      if (!updated && neutral?.path === path && (vault.getFileByPath(path) !== neutral || shelf !== null)) throw shelfProtected;
      return shelf;
    };
    const checkEditors = () => {
      for (const { path, text } of openEditorsMatching(t => bookOf(t) === book.sha256)) check(path, text);
    };
    let remainingWrites: number | undefined;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      await searched();
      for (const [path, entry] of [...known]) if (entry.sha256 === book.sha256) await settle(path);
      const seen = changes;
      const isStale = () => reading.size > 0 || !complete || changes !== seen;
      const { notes, problems } = await notesOf(book.sha256);
      if (isStale()) continue;
      if (problems.length) throw new Error(problems[0]);

      const byPath = new Map<string, { path: string; text: string; fromOpen: boolean }>();
      for (const note of notes) byPath.set(note.path, { ...note, fromOpen: false });
      for (const openNote of openEditorsMatching(t => bookOf(t) === book.sha256)) {
        if (!byPath.has(openNote.path)) byPath.set(openNote.path, { ...openNote, fromOpen: true });
      }
      if (!byPath.size) {
        if (!shelfChange.shelf && !shelfChange.favorite) return;
        // Creation can persist and still reject. Only a confirmed, neutral note
        // proceeds through the same guarded promotion as an existing note.
        if (shelfChange.onOpen && (neutral || written.length)) throw shelfProtected;
        const before = newNote(book);
        const body = shelfChange.onOpen ? before : setShelfProperties(before, shelfChange);
        const created = await createFile(
          book,
          () => (isStale() || openEditorsMatching(t => bookOf(t) === book.sha256).length ? null : body),
          entry => entry.sha256 === book.sha256,
          { sha256: book.sha256 },
          shelfChange.onOpen,
        );
        if (created) {
          if (!shelfChange.onOpen) return;
          if (!created.file) throw new Error("the new book note couldn't be confirmed");
          neutral = created.file;
        }
        continue;
      }

      const targets = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      let retry = false;
      for (const target of targets) {
        if (target.fromOpen) await settle(target.path);
      }
      if (isStale()) continue;

      // More than one editor can have unsaved changes for the same file.
      if (shelfChange.onOpen) checkEditors();
      const toUpdate: { path: string; fromOpen: boolean }[] = [];
      for (const target of targets) {
        const current = target.fromOpen ? target.text : effectiveText(target.path, target.text);
        if (bookOf(current) !== book.sha256) { retry = true; break; }
        if (shelfChange.onOpen && check(target.path, current) === "reading-now") continue;
        const next = setShelfProperties(current, shelfChange);
        if (next !== current) toUpdate.push({ path: target.path, fromOpen: target.fromOpen });
      }
      if (retry) continue;
      if (!toUpdate.length) return;

      remainingWrites ??= toUpdate.length;
      let allOk = true;
      for (const target of toUpdate) {
        const file = shelfChange.onOpen ? vault.getFileByPath(target.path) : null;
        const ok = await change(target.path, text => {
          if (bookOf(text) !== book.sha256) return null;
          // A sync or an editor may have changed the shelf since preflight. Undo earlier notes too.
          if (shelfChange.onOpen) {
            if (isStale()) return null;
            checkEditors();
            check(target.path, text);
          }
          const after = setShelfProperties(text, shelfChange);
          if (after !== text) written.push({ path: target.path, file, before: text, after });
          return after;
        });
        if (!ok) { allOk = false; break; }
        if (target.fromOpen) await look(target.path, true);
        // Even the last save can race a sync after the process callback. Finish only
        // once a fresh snapshot confirms there are no more eligible changes.
        if (shelfChange.onOpen) {
          if (remainingWrites-- > 0) attempt--;
          allOk = false;
          break;
        }
      }
      if (allOk) return;
    }
    throw new Error("the book's note keeps changing");
  }

  async function addDetachedNow(info: BookInfo, source: SourceRef, highlights: readonly Highlight[]): Promise<string[]> {
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      await searched();
      for (const [path, entry] of [...known]) if (sameSource(entry.source, source)) await settle(path);
      const seen = changes;
      const isStale = () => reading.size > 0 || !complete || changes !== seen;
      const { notes, problems } = await notesOfSource(source);
      if (isStale()) continue;
      if (problems.length) throw new Error(problems[0]);
      if (!notes.length) {
        const open = openEditorsMatching(t => sameSource(sourceOf(t) ?? undefined, source));
        if (open.length) {
          if (!filterNew(open, highlights).length) return [];
          const path = open[0]!.path;
          await settle(path);
          let addedIds: string[] = [];
          const ok = await change(path, text => {
            if (isStale() || !sameSource(sourceOf(text) ?? undefined, source)) return null;
            const sha256 = bookOf(text);
            const others = openEditorsMatching(t => sameSource(sourceOf(t) ?? undefined, source), path, text);
            const fresh = filterNew([{ path, text }, ...others], highlights);
            addedIds = fresh.map(({ id }) => id);
            if (!fresh.length) return text;
            return insertHighlights(text, sha256, fresh);
          });
          if (ok) {
            await look(path, true);
            return addedIds;
          }
          continue;
        }
        const fresh = filterNew([], highlights);
        const body = insertHighlights(newDetachedNote(info, source), null, fresh);
        const nameRef: BookRef = { path: "", sha256: "", title: info.title, author: info.author };
        if (await createFile(
          nameRef,
          () => (isStale() || openEditorsMatching(t => sameSource(sourceOf(t) ?? undefined, source)).length ? null : body),
          entry => sameSource(entry.source, source),
          { sha256: null, source },
        )) {
          return fresh.map(({ id }) => id);
        }
        continue;
      }
      const note = notes[0]!;
      let addedIds: string[] = [];
      const ok = await change(note.path, text => {
        if (isStale() || !sameSource(sourceOf(text) ?? undefined, source)) return null;
        const sha256 = bookOf(text);
        const open = openEditorsMatching(t => sameSource(sourceOf(t) ?? undefined, source), note.path, text);
        const fresh = filterNew([...notes.filter(other => other.path !== note.path), { path: note.path, text }, ...open], highlights);
        addedIds = fresh.map(({ id }) => id);
        if (!fresh.length) return text;
        return insertHighlights(text, sha256, fresh);
      });
      if (ok) return addedIds;
    }
    throw new Error("the book's note keeps changing");
  }

  /**
   * Runs `job` with the notes that `find` gives and `matches` knows by their text, again whenever one changes meanwhile.
   * Its `write` tells `edit` what the others have at that very moment, in open editors too.
   */
  async function amongNotes<T>(
    find: () => ReturnType<typeof notesOf>,
    matches: (text: string) => boolean,
    job: (
      notes: Note[], write: (path: string, edit: (text: string, others: BookNote[]) => string | null) => Promise<boolean>, isStale: () => boolean,
    ) => Promise<T | undefined>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      await searched();
      for (const { path } of (await find()).notes) await settle(path);
      const seen = changes;
      const isStale = () => reading.size > 0 || !complete || changes !== seen;
      const found = await find();
      if (isStale()) continue;
      if (found.problems.length) throw new Error(found.problems[0]); // it may have what counts
      const notes = found.notes.filter(({ text }) => matches(text));
      const result = await job(notes, (path, edit) => change(path, text => (isStale() ? null : edit(text,
        [...notes.filter(note => note.path !== path), ...openEditorsMatching(matches, path, text)].map(note => parseBookNote(note.path, note.text))))), isStale);
      if (result !== undefined) return result;
    }
    throw new Error("the book's notes keep changing");
  }

  async function fillShelfNow(book: BookRef, kept: { shelf: Shelf | null; favorite: boolean }): Promise<{ shelf: Shelf | null; favorite: boolean }> {
    let set: { shelf: Shelf | null; favorite: boolean } = { shelf: null, favorite: false };
    if (!kept.shelf && !kept.favorite) return set;
    const isOfBook = (text: string) => bookOf(text) === book.sha256;
    return amongNotes(() => notesOf(book.sha256), isOfBook, async (notes, write, isStale) => {
      const path = (notes[0] ?? openEditorsMatching(isOfBook)[0])?.path;
      if (path === undefined) {
        const text = fillIn(newNote(book), kept);
        const isCreated = await createFile(
          book, () => (isStale() || openEditorsMatching(isOfBook).length ? null : text), entry => entry.sha256 === book.sha256, { sha256: book.sha256 },
        );
        return isCreated ? kept : undefined;
      }
      // One note is enough, as the library looks at all of them.
      const done = await write(path, (text, others) => {
        if (!isOfBook(text)) return null;
        const filled = fillIn(text, kept, others);
        const before = parseBookNote(path, text), after = parseBookNote(path, filled);
        set = { shelf: before.shelf ? null : after.shelf, favorite: !before.favorite && after.favorite };
        return filled;
      });
      if (done && !notes.length) await look(path, true);
      return done ? set : undefined;
    });
  }

  async function keepDetachedNow(
    source: SourceRef,
    kept: { shelf?: Shelf | null; favorite?: boolean; progress?: ImportedProgress | null },
  ): Promise<void> {
    const isWaiting = (text: string) => bookOf(text) === null && sameSource(sourceOf(text) ?? undefined, source);
    await amongNotes(() => notesOfSource(source), isWaiting, async (notes, write) => {
      // A sync can leave two. What one of them has, the other doesn't need.
      const path = (notes.find(({ path, text }) => parseBookNote(path, text).progress) ?? notes[0])?.path;
      if (path === undefined) throw new Error("there is no note of this book without a file");
      return await write(path, (text, others) => (isWaiting(text) ? fillIn(text, kept, others) : null)) || undefined;
    });
  }

  async function setProgressNow(note: BookNote, progress: ImportedProgress | null): Promise<boolean> {
    const shown = note.progress;
    if (!shown) return false;
    await settle(note.path);
    // Another book's note can be at this path by now, even with the same progress.
    return change(note.path, text =>
      (bookOf(text) === note.sha256 && sameSource(sourceOf(text) ?? undefined, note.source) ? replaceProgress(text, shown, progress) : null));
  }

  async function attachNow(note: BookNote, book: BookRef, placements: readonly Placement[]): Promise<void> {
    if (note.sha256 !== null && note.sha256 !== book.sha256) throw new Error("the note has another book already");
    if (!note.source) throw new Error("the note isn't an imported book note");
    await amongNotes(() => notesOf(book.sha256), text => bookOf(text) === book.sha256, async (_, write) => {
      await settle(note.path);
      if (!await exists(note.path)) throw new Error("the note isn't there any more");
      return await write(note.path, (text, others) => {
        const attached = attachNote(text, book, placements, note.source, note.highlights, quoteReference);
        return bookOf(text) === null ? yieldShelf(attached, others) : attached; // or another device has connected it
      }) || undefined;
    });
    await look(note.path, true);
  }

  return {
    async load({ sha256 }) {
      const highlights = new Map<string, Highlight>();
      const { notes, problems } = await notesOf(sha256);
      for (const { path, text } of notes) {
        const parsed = parseNote(text);
        for (const { highlight } of parsed.entries) {
          if (!highlights.has(highlight.id)) highlights.set(highlight.id, highlight);
        }
        problems.push(...parsed.problems.map(problem => `${path}, ${problem}`));
      }
      return { highlights: [...highlights.values()], problems };
    },
    add: (book, highlight) => inTurn(() => addNow(book, highlight)),
    remove: (book, shown) => inTurn(() => removeNow(book, shown)),
    update: (book, shown, changeSpec) => inTurn(() => updateNow(book, shown, changeSpec)),
    addMany: (book, highlights) => inTurn(() => addManyNow(book, highlights)),
    markReadingNow: (book, eligible) => inTurn(async () => {
      if (!eligible || await eligible) await setShelfNow(book, { shelf: "reading-now", onOpen: true });
    }),
    setShelf: (book, shelfChange) => inTurn(() => setShelfNow(book, shelfChange)),
    fillShelf: (book, kept) => inTurn(() => fillShelfNow(book, kept)),
    async notes() {
      await searched();
      const paths = [...known].filter(([, entry]) => isBookNote(entry) || entry.problem).map(([path]) => path).sort();
      const found = await Promise.all(paths.map(async path => ({ path, ...await look(path) })));
      const problems = found.flatMap(({ problem }) => problem ?? []);
      if (problems.length) throw new Error(problems[0]);
      return found.flatMap(({ path, text, sha256, source }) =>
        (text !== undefined && (sha256 || source) ? [parseBookNote(path, text)] : []));
    },
    searched,
    onChange({ sha256 }, listener) {
      start();
      const own = listeners.get(sha256) ?? new Set();
      const entry = () => listener(); // the same function may be given twice
      listeners.set(sha256, own.add(entry));
      return () => {
        if (own.delete(entry) && !own.size && listeners.get(sha256) === own) listeners.delete(sha256);
      };
    },
    onAnyChange(listener) {
      start();
      const entry = () => listener();
      anyListeners.add(entry);
      return () => { anyListeners.delete(entry); };
    },
    addDetached: (info, source, highlights) => inTurn(() => addDetachedNow(info, source, highlights)),
    keepDetached: (source, kept) => inTurn(() => keepDetachedNow(source, kept)),
    setProgress: (note, progress) => inTurn(() => setProgressNow(note, progress)),
    attach: (note, book, placements) => inTurn(() => attachNow(note, book, placements)),
  };
}
