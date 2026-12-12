import { afterEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { viewShown } from "@/editor/api";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { highlightingLevelField, setHighlightingLevel } from "@/editor/core/cm/localAppearance";
import type { SemanticTokens } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { lspDoc } from "../lsp";
import { semanticExtension, semanticHighlights } from "./index";
import { decodePalette, paletteField, paletteHighlights, paletteStyle, protectPalette, setPalette } from "./palette";

const server = vi.hoisted(() => ({
  requests: [] as Array<(tokens: SemanticTokens | null) => void>,
  listeners: new Set<(server: number) => void>(),
}));

vi.mock("../lsp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lsp")>()),
  lspRequest: () => new Promise<SemanticTokens | null>((resolve) => server.requests.push(resolve)),
}));
vi.mock("../availability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../availability")>()),
  onLspRefresh: (_kind: string, fn: (server: number) => void) => {
    server.listeners.add(fn);
    return () => server.listeners.delete(fn);
  },
  onServerSettled: () => () => {},
}));

const styles = [
  { light: 0x006747, dark: 0x65dba9 },
  { light: 0x904c00, dark: 0xfbc16d },
];
const sidecar = (data: number[]) => ({ version: 1, styles, data });
const pair = (i: number) =>
  `--openidea-palette-light:#${styles[i]!.light.toString(16).padStart(6, "0")};--openidea-palette-dark:#${styles[i]!.dark.toString(16)}`;
const plain = { data: [], tokenTypes: [], tokenModifiers: [] } satisfies SemanticTokens;
const notice = () => server.listeners.forEach((fn) => fn(0));

function positions(marks: DecorationSet): Array<[number, number, string | undefined]> {
  const ranges: Array<[number, number, string | undefined]> = [];
  for (const it = marks.iter(); it.value; it.next()) ranges.push([it.from, it.to, paletteStyle(it.value)]);
  return ranges;
}

function editor(virtual = false) {
  return new EditorView({
    parent: document.body,
    doc: "abc def ghi",
    extensions: [
      lspDoc.of({ doc: 91, path: "colors.txt", language: "plaintext", readOnly: virtual, uiMode: null, virtual }),
      highlightingLevelField,
      semanticExtension(),
    ],
  });
}

afterEach(() => {
  useRemote.setState({ lost: null });
  server.requests.length = 0;
  vi.useRealTimers();
});

describe("palette sidecar", () => {
  it("bounds UTF-16 offsets and emits only fixed foreground variables", () => {
    const doc = Text.of(["a😀漢b", "xy"]);
    const input = sidecar([
      0,
      0,
      1,
      0, // a
      0,
      1,
      1,
      1, // inside a surrogate pair
      0,
      1,
      2,
      1, // emoji
      0,
      2,
      2,
      1, // overlapping and half a surrogate
      0,
      3,
      1,
      0, // 漢
      0,
      4,
      3,
      0, // crosses the line
      0,
      4,
      1,
      3, // missing style
      1,
      0,
      1,
      1, // x
      0,
      4,
      1,
      0, // out of order
      1,
      1,
      0,
      0, // empty
      2,
      0,
      1,
      1, // missing line
      1,
      1,
      1,
      0, // y
    ]);
    expect(positions(decodePalette(doc, input, 0)!.marks)).toEqual([
      [0, 1, pair(0)],
      [1, 3, pair(1)],
      [3, 4, pair(0)],
      [6, 7, pair(1)],
      [7, 8, pair(0)],
    ]);
  });

  it("does not use unknown versions, untrusted style values or excess marks", () => {
    const doc = Text.of(["ab"]);
    const valid = sidecar([0, 0, 1, 0, 0, 1, 1, 1]);
    for (const bad of [
      null,
      { ...valid, version: 0 },
      { ...valid, data: [0, 0] },
      { ...valid, retry: "yes" },
      { ...valid, styles: [{ light: "var(--x)", dark: 0 }] },
      { ...valid, styles: [{ light: 0x1000000, dark: 0 }] },
      { ...valid, styles: Array.from({ length: 513 }, () => styles[0]) },
    ])
      expect(decodePalette(doc, bad, 0)).toBeNull();
    expect(decodePalette(doc, valid, 65_535)).toBeNull();
    expect(decodePalette(doc, { version: 1, data: [], styles: [], retry: true }, 65_536)?.retry).toBe(true);
  });

  it("drops only edited marks and never resurrects them on undo", () => {
    const view = new EditorView({ doc: "x ab cd ef", extensions: [history(), paletteField] });
    try {
      const marks = decodePalette(view.state.doc, sidecar([0, 2, 2, 0, 0, 5, 2, 1, 0, 8, 2, 1]), 0)!.marks;
      view.dispatch({ effects: setPalette.of(marks) });
      view.dispatch({
        changes: [
          { from: 0, insert: "!" },
          { from: 5, to: 6, insert: "C" },
        ],
      });
      expect(positions(paletteHighlights(view.state))).toEqual([
        [3, 5, pair(0)],
        [9, 11, pair(1)],
      ]);
      expect(undo(view)).toBe(true);
      expect(positions(paletteHighlights(view.state))).toEqual([
        [2, 4, pair(0)],
        [8, 10, pair(1)],
      ]);
    } finally {
      view.destroy();
    }
  });

  it("drops a whole intersecting palette mark only for authoritative syntax", () => {
    const doc = Text.of(["abc def ghi"]);
    const marks = decodePalette(doc, sidecar([0, 0, 3, 0, 0, 4, 3, 1, 0, 8, 3, 0]), 0)!.marks;
    const semantic = Decoration.set([
      Decoration.mark({ paletteProtected: true }).range(2, 4),
      Decoration.mark({ paletteProtected: false }).range(4, 7),
      Decoration.mark({ paletteProtected: true }).range(8, 9),
    ]);
    expect(positions(protectPalette(marks, semantic, 0, doc.length))).toEqual([[4, 7, pair(1)]]);
  });
});

describe("palette request lifecycle", () => {
  it("coalesces invalidations and ignores stale marks and stale nulls", async () => {
    vi.useFakeTimers();
    const view = editor();
    try {
      const first = server.requests[0]!;
      notice();
      notice();
      await vi.advanceTimersByTimeAsync(600);
      expect(server.requests).toHaveLength(2);
      server.requests[1]!({ ...plain, pluginPalette: sidecar([0, 4, 3, 1]) });
      await vi.advanceTimersByTimeAsync(0);
      first(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(positions(paletteHighlights(view.state))).toEqual([[4, 7, pair(1)]]);

      view.dispatch({ changes: { from: 0, insert: "x" } });
      await vi.advanceTimersByTimeAsync(600);
      expect(positions(paletteHighlights(view.state))).toEqual([[5, 8, pair(1)]]);
      useRemote.setState({ lost: "test" });
      await vi.advanceTimersByTimeAsync(0);
      expect(paletteHighlights(view.state).size).toBe(0);
      server.requests[2]!({ ...plain, pluginPalette: sidecar([0, 5, 3, 0]) });
      await vi.advanceTimersByTimeAsync(600);
      expect(server.requests).toHaveLength(3);
      expect(paletteHighlights(view.state).size).toBe(0);
      useRemote.setState({ lost: null });
      await vi.advanceTimersByTimeAsync(600);
      expect(server.requests).toHaveLength(4);
    } finally {
      view.destroy();
    }
    expect(server.listeners.size).toBe(0);
  });

  it("does not reattach old marks when a kept view was hidden during invalidation", async () => {
    vi.useFakeTimers();
    const view = editor();
    try {
      const answer = { ...plain, pluginPalette: sidecar([0, 0, 3, 0]) };
      server.requests[0]!(answer);
      await vi.advanceTimersByTimeAsync(0);
      expect(paletteHighlights(view.state).size).toBe(1);
      view.dom.remove();
      notice();
      await vi.advanceTimersByTimeAsync(600);
      expect(server.requests).toHaveLength(1);
      expect(paletteHighlights(view.state).size).toBe(0);
      document.body.append(view.dom);
      view.dispatch({ effects: viewShown.of(null) });
      await vi.advanceTimersByTimeAsync(600);
      expect(server.requests).toHaveLength(2);
      expect(paletteHighlights(view.state).size).toBe(0);
      server.requests[1]!(answer);
      await vi.advanceTimersByTimeAsync(0);
      expect(paletteHighlights(view.state).size).toBe(1);
    } finally {
      view.destroy();
    }
  });

  it("honours None without losing a valid cached answer, but never restores invalidated marks", async () => {
    vi.useFakeTimers();
    const view = editor();
    try {
      server.requests[0]!({ ...plain, pluginPalette: sidecar([0, 0, 3, 0]) });
      await vi.advanceTimersByTimeAsync(0);
      expect(paletteHighlights(view.state).size).toBe(1);
      const level = async (value: "none" | "syntax") => {
        view.dispatch({ effects: setHighlightingLevel.of(value) });
        await vi.advanceTimersByTimeAsync(0);
        return paletteHighlights(view.state).size;
      };
      expect(await level("none")).toBe(0);
      expect(await level("syntax")).toBe(1);
      expect(server.requests).toHaveLength(1);
      await level("none");
      notice();
      expect(await level("syntax")).toBe(0);
    } finally {
      view.destroy();
    }
  });

  it("tries a late palette only once per document version and invalidation", async () => {
    vi.useFakeTimers();
    const view = editor();
    const late = { ...plain, pluginPalette: { version: 1, data: [], styles: [], retry: true } };
    try {
      server.requests[0]!(late);
      await vi.advanceTimersByTimeAsync(499);
      expect(server.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(server.requests).toHaveLength(2);
      server.requests[1]!(late);
      await vi.advanceTimersByTimeAsync(2000);
      expect(server.requests).toHaveLength(2);
      view.dispatch({ changes: { from: 1, insert: "x" } });
      await vi.advanceTimersByTimeAsync(600);
      server.requests[2]!(late);
      await vi.advanceTimersByTimeAsync(500);
      expect(server.requests).toHaveLength(4);
    } finally {
      view.destroy();
    }
  });

  it("does not render a palette in a virtual document or suppress its existing semantic marks", async () => {
    vi.useFakeTimers();
    const view = editor(true);
    try {
      server.requests[0]!({
        data: [0, 0, 3, 0, 0],
        tokenTypes: ["property"],
        tokenModifiers: [],
        pluginPalette: sidecar([0, 0, 3, 0]),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(semanticHighlights(view.state).size).toBe(1);
      expect(paletteHighlights(view.state).size).toBe(0);
    } finally {
      view.destroy();
    }
  });
});
