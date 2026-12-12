import { Decoration, EditorView } from "@codemirror/view";
import { commands } from "../src/platform/ipc";
import { setInvokeRoute } from "../src/platform/tauriCore";
import { schemeCss } from "../src/platform/colorScheme";
import { installColorScheme } from "../src/editor/core/colorSchemeRuntime";
import { renderLineContent } from "../src/editor/core/cm/renderLineContent";
import { lspDoc } from "../src/editor/lsp/lsp";
import { semanticExtension } from "../src/editor/lsp/semantic";
import { lspTheme } from "../src/editor/lsp/theme";
import manifest from "../crates/ide-plugin/tests/fixtures/semantic-palettes/plugin.toml?raw";
import "../src/styles/global.css";

setInvokeRoute(() => null);
if (new URLSearchParams(location.search).has("palette")) palettes();
else roles();

function roles() {
  commands.lspSemanticTokens = async () => ({
    status: "ok",
    data: {
      tokenTypes: ["namespace", "class", "function", "parameter", "variable", "property", "selfTypeKeyword"],
      tokenModifiers: ["declaration", "static", "deprecated", "constant"],
      data: [
        0, 0, 7, 0, 0, 1, 0, 6, 1, 0, 2, 0, 6, 2, 1, 3, 0, 5, 3, 0, 4, 0, 5, 4, 8, 5, 0, 6, 2, 7, 6, 0, 5, 5, 6, 7, 0,
        4, 6, 0,
      ],
    },
  });
  const style = document.createElement("style");
  style.textContent = schemeCss("dark", {
    dark: {
      keyword: { foreground: "#99bbdd", background: "#ddeeff", italic: true },
      packageReference: { foreground: "#446688", background: "#ddeeff", italic: true },
      className: { foreground: "#557799", background: "#ddeeff", bold: true },
      functionDeclaration: {
        foreground: "#6688aa",
        background: "#ddeeff",
        bold: true,
        italic: false,
        effect: "underline",
      },
      parameter: { foreground: "#7799bb", background: "#ddeeff", bold: true },
      constant: { foreground: "#88aacc", background: "#ddeeff", bold: true },
    },
  });
  document.head.append(style);
  new EditorView({
    parent: document.body,
    doc: "package\nSample\nrender\ninput\nLimit\nlegacy\nfield\nSelf",
    extensions: [
      lspTheme,
      lspDoc.of({ doc: 1, path: "demo.ts", language: "typescript", uiMode: "TypeScript", readOnly: false }),
      semanticExtension(),
    ],
  });
}

function palettes() {
  const root = document.documentElement;
  root.dataset.theme = "light";
  installColorScheme();
  const parse = (kind: string) =>
    [
      ...manifest
        .split(`${kind} = [`)[1]!
        .split("]")[0]!
        .matchAll(/#([A-F0-9]{6})/g),
    ].map((m) => Number.parseInt(m[1]!, 16));
  const dark = parse("dark");
  const styles = parse("light").map((light, i) => ({ light, dark: dark[i]! }));
  let calls = 0;
  commands.lspSemanticTokens = async (doc) => {
    root.dataset.paletteCalls = String(++calls);
    return {
      status: "ok",
      data: {
        tokenTypes: ["function", "property", "comment"],
        tokenModifiers: ["deprecated"],
        data: [0, 0, 32, 0, 1, 0, 33, 6, 1, 0, 1, 0, 8, 2, 0],
        ...(doc !== 2 && {
          pluginPalette: {
            version: doc === 3 ? 2 : 1,
            styles,
            data: [...styles.flatMap((_, i) => [0, i, 1, i]), 1, 0, 8, 0, 1, 9, 4, 1],
          },
        }),
      },
    };
  };
  const text = "abcdefghijklmnopqrstuvwxyz012345 legacy unmarked\ninactive link";
  const link = text.indexOf("link");
  for (const [doc, id] of [
    [1, "coloured"],
    [2, "control"],
    [3, "invalid"],
  ] as const) {
    const parent = document.createElement("div");
    parent.id = id;
    document.body.append(parent);
    new EditorView({
      parent,
      doc: text,
      extensions: [
        lspTheme,
        lspDoc.of({ doc, path: `${id}.cpp`, language: "cpp", uiMode: "C++", readOnly: false }),
        semanticExtension(),
        EditorView.decorations.of(Decoration.set(Decoration.mark({ class: "cm-lsp-link" }).range(link, link + 4))),
        EditorView.updateListener.of((update) => {
          if (doc !== 1 || !update.view.dom.querySelector(".cm-sem-plugin-palette")) return;
          const preview =
            document.getElementById("line-preview") ?? update.view.dom.appendChild(document.createElement("div"));
          preview.id = "line-preview";
          preview.replaceChildren();
          renderLineContent(update.state, 1, preview);
        }),
      ],
    });
  }
}
