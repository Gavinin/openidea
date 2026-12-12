import { StateEffect, StateField, type EditorState, type Range, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet } from "@codemirror/view";
import { highlightingLevelOf, setHighlightingLevel } from "@/editor/core/cm/localAppearance";

const CLASS = "cm-sem-plugin-palette";
const MAX_STYLES = 512;
const MAX_MARKS = 65_536;
const u32 = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const rgb = (n: unknown): n is number => u32(n) && n <= 0xffffff;
const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

function boundary(text: string, at: number): boolean {
  if (at === 0 || at === text.length) return true;
  const hi = text.charCodeAt(at - 1);
  const lo = text.charCodeAt(at);
  return !(hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff);
}

export function decodePalette(
  doc: Text,
  input: unknown,
  baseCount: number,
): { marks: DecorationSet; retry: boolean } | null {
  if (typeof input !== "object" || input === null) return null;
  const { version, styles, data, retry } = input as {
    version?: unknown;
    styles?: unknown;
    data?: unknown;
    retry?: unknown;
  };
  if (
    version !== 1 ||
    !Array.isArray(styles) ||
    styles.length > MAX_STYLES ||
    !Array.isArray(data) ||
    data.length % 4 !== 0 ||
    data.length / 4 > Math.max(0, MAX_MARKS - baseCount) ||
    (retry !== undefined && typeof retry !== "boolean")
  )
    return null;

  const marks = styles.map((style: unknown) => {
    if (typeof style !== "object" || style === null) return null;
    const { light, dark } = style as { light?: unknown; dark?: unknown };
    if (!rgb(light) || !rgb(dark)) return null;
    const value = `--openidea-palette-light:${hex(light)};--openidea-palette-dark:${hex(dark)}`;
    return Decoration.mark({ class: CLASS, attributes: { style: value } });
  });
  if (marks.includes(null)) return null;
  let line: ReturnType<Text["line"]> | undefined;
  let previousEnd = 0;
  const ranges: Range<Decoration>[] = [];
  for (let i = 0; i < data.length; i += 4) {
    const [row, col, length, index]: unknown[] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
    if (!u32(row) || row >= doc.lines || !u32(col) || !u32(length) || !length || !u32(index)) continue;
    const mark = marks[index];
    if (!mark) continue;
    if (line?.number !== row + 1) line = doc.line(row + 1);
    const end = col + length;
    const from = line.from + col;
    if (end > line.length || from < previousEnd || !boundary(line.text, col) || !boundary(line.text, end)) continue;
    previousEnd = line.from + end;
    ranges.push(mark.range(from, previousEnd));
  }
  return { marks: Decoration.set(ranges), retry: retry === true };
}

interface Span {
  from: number;
  to: number;
}

/** A prefix maximum also handles nested or partially overlapping syntax ranges. */
function intersects(spans: Span[], inclusive: boolean) {
  spans.sort((a, b) => a.from - b.from);
  const ends: number[] = [];
  for (const r of spans) ends.push(Math.max(ends.at(-1) ?? -1, r.to));
  return (from: number, to: number) => {
    let lo = 0,
      hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const start = spans[mid]!.from;
      if (start < to || (inclusive && start === to)) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && (inclusive ? ends[lo - 1]! >= from : ends[lo - 1]! > from);
  };
}

export const setPalette = StateEffect.define<DecorationSet>();

export const paletteField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const e of tr.effects) if (e.is(setHighlightingLevel) && e.value === "none") return Decoration.none;
    for (const e of tr.effects) if (e.is(setPalette)) return e.value;
    if (!marks.size || !tr.docChanged) return marks;
    const spans: Span[] = [];
    tr.changes.iterChangedRanges((from, to) => spans.push({ from, to }));
    const touched = intersects(spans, true);
    // A disjoint mark maps to exactly the same text; never extend one over a change or insertion.
    return marks
      .update({
        filterFrom: spans[0]!.from,
        filterTo: spans.at(-1)!.to,
        filter: (from, to) => !touched(from, to),
      })
      .map(tr.changes);
  },
});

export function paletteHighlights(state: EditorState): DecorationSet {
  return highlightingLevelOf(state) === "none"
    ? Decoration.none
    : (state.field(paletteField, false) ?? Decoration.none);
}

export function paletteStyle(mark: Decoration): string | undefined {
  if (mark.spec.class === CLASS) return (mark.spec.attributes as { style?: string } | undefined)?.style;
}

export function protectPalette(marks: DecorationSet, semantic: DecorationSet, from: number, to: number): DecorationSet {
  if (!marks.size) return marks;
  const syntax: Span[] = [];
  semantic.between(from, to, (from, to, mark) => {
    if (mark.spec.paletteProtected) syntax.push({ from, to });
  });
  if (!syntax.length) return marks;
  const overlaps = intersects(syntax, false);
  return marks.update({ filterFrom: from, filterTo: to, filter: (from, to) => !overlaps(from, to) });
}
