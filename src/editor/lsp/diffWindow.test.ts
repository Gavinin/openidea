import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { diffSideExtensions, type EditorDocContext } from "@/editor/api";
import { activateDiffWindow } from "@/features/vcs/DiffWindow";
import { workingDiffData } from "@/features/vcs/diffInput";
import { IDE_EVENT, type IdeEvent, type RemoteSession } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { disableRemote } from "@/platform/remote";
import { hasInvokeRoute } from "@/platform/tauriCore";
import { deferred } from "@/test/deferred";
import { activateDiffLsp } from ".";
import { semanticHighlights } from "./semantic";
import { paletteHighlights } from "./semantic/palette";

vi.mock("@/editor/core/embeddedDocuments", () => ({
  activateEmbeddedDocuments: () => ({ save: async () => {} }),
}));

describe("diff window language features", () => {
  it("gives the panes of a window without editor tabs the editor's semantic colours", () => {
    const ctx = { doc: 1, path: "/p/AttachmentTypeResource.java", language: "java" } as EditorDocContext;
    expect(diffSideExtensions(ctx)).toEqual([]);
    const off = activateDiffLsp();
    try {
      expect(diffSideExtensions(ctx).flat()).not.toHaveLength(0);
    } finally {
      off();
    }
    expect(diffSideExtensions(ctx)).toEqual([]);
  });
});

describe("standalone working-copy Diff palettes", () => {
  const root = "/workspace";
  const repo = `${root}/repo`;
  const ctx: EditorDocContext = {
    doc: 7,
    path: `${repo}/colors.txt`,
    language: "plaintext",
    uiMode: null,
    readOnly: false,
  };
  const remote: RemoteSession = {
    target: { kind: "ssh", config: "box" },
    root,
    host: "box",
    os: "linux",
    commands: ["project_current", "vcs_roots", "lsp_semantic_tokens", "lsp_document_highlights"],
  };
  const answer = {
    data: [0, 4, 3, 0, 0],
    tokenTypes: ["property"],
    tokenModifiers: [],
    pluginPalette: { version: 1, styles: [{ light: 0x006747, dark: 0x65dba9 }], data: [0, 0, 3, 0] },
  };
  const pending: Array<(result: typeof answer) => void> = [];
  const launch = vi.fn(() => ({ diffWindow: workingDiffData(ctx.path) }));
  const project = { name: "workspace", root, trusted: true, settings: {} };
  const currentProject = vi.fn<() => typeof project | Promise<typeof project>>();
  const currentRemote = vi.fn<() => RemoteSession | null | Promise<RemoteSession>>();
  const reconnect = vi.fn(() => null);
  let view: EditorView | undefined;
  let stopWindow: (() => void) | undefined;
  let stopLsp: (() => void) | undefined;

  function hostCommand(command: string) {
    switch (command) {
      case "project_current":
        return currentProject();
      case "vcs_roots":
      case "lsp_document_highlights":
        return [];
      case "lsp_semantic_tokens":
        return new Promise<typeof answer>((resolve) => pending.push(resolve));
      default:
        throw new Error(`Unexpected host command: ${command}`);
    }
  }

  const invokeRemote = vi.fn((command: string) =>
    Promise.resolve(hostCommand(command)).then((result) => JSON.stringify(result)),
  );

  beforeAll(() => {
    mockWindows("diff-main-1");
    mockIPC(
      (command, args) => {
        switch (command) {
          case "remote_current":
            return currentRemote();
          case "remote_invoke":
            return invokeRemote((args as { cmd: string }).cmd);
          case "settings_get_global":
            return {};
          case "window_take_launch":
            return launch();
          case "remote_connect":
            return reconnect();
          case "project_current":
          case "vcs_roots":
          case "lsp_semantic_tokens":
          case "lsp_document_highlights":
            return hostCommand(command);
        }
        return null;
      },
      { shouldMockEvents: true },
    );
  });
  beforeEach(() => {
    vi.useFakeTimers();
    currentProject.mockReturnValue(project);
    currentRemote.mockReturnValue(null);
  });
  afterEach(() => {
    view?.destroy();
    view = undefined;
    stopWindow?.();
    stopWindow = undefined;
    stopLsp?.();
    stopLsp = undefined;
    pending.length = 0;
    launch.mockClear();
    invokeRemote.mockClear();
    currentProject.mockReset();
    currentRemote.mockReset();
    reconnect.mockClear();
    disableRemote();
    useProject.setState(useProject.getInitialState());
    vi.useRealTimers();
  });
  afterAll(clearMocks);

  const notify = (event: IdeEvent) => emit(IDE_EVENT, event);
  const trust = (root: string, trusted: boolean): IdeEvent => ({ type: "projectTrustChanged", root, trusted });
  const lost = (host: string): IdeEvent => ({ type: "remoteConnectionLost", host, takenOver: false });
  const start = () => {
    stopLsp = activateDiffLsp();
    stopWindow = activateDiffWindow("main");
  };
  async function openPane() {
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    // Use the same contribution the live DiffEditor pane applies to its attached document.
    view = new EditorView({ parent: document.body, doc: "abc def", extensions: diffSideExtensions(ctx) });
    await vi.advanceTimersByTimeAsync(0);
    return view;
  }

  it.each(["trust revocation", "remote loss"] as const)(
    "clears marks and rejects a late answer after %s",
    async (event) => {
      const onRemote = event === "remote loss";
      if (onRemote) currentRemote.mockReturnValue(remote);
      start();
      const pane = await openPane();
      expect(pending).toHaveLength(1);
      pending[0]!(answer);
      await vi.advanceTimersByTimeAsync(0);
      expect(paletteHighlights(pane.state).size).toBe(1);
      // An edit outside the coloured tokens keeps the existing marks while the next result is pending.
      pane.dispatch({ changes: { from: 7, insert: "!" } });
      await vi.advanceTimersByTimeAsync(600);
      expect(pending).toHaveLength(2);
      if (onRemote) expect(invokeRemote.mock.calls.filter(([cmd]) => cmd === "lsp_semantic_tokens")).toHaveLength(2);
      await notify(onRemote ? lost("another host") : trust(repo, false));
      expect(paletteHighlights(pane.state).size).toBe(1);

      await notify(onRemote ? lost(remote.host) : trust(root, false));
      expect(paletteHighlights(pane.state).size).toBe(0);
      expect(semanticHighlights(pane.state).size).toBe(1);
      pending[1]!(answer);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(pending).toHaveLength(2);
      expect(paletteHighlights(pane.state).size).toBe(0);
      expect(hasInvokeRoute()).toBe(onRemote);
      expect(reconnect).not.toHaveBeenCalled();
    },
  );

  it("does not start palette requests using a trust snapshot superseded during startup", async () => {
    const snapshot = deferred<typeof project>();
    currentProject.mockReturnValue(snapshot.promise);
    start();
    await vi.waitFor(() => expect(currentProject).toHaveBeenCalledOnce());
    await notify(trust(root, false));
    snapshot.resolve(project);
    await openPane();
    await vi.advanceTimersByTimeAsync(600);
    expect(pending).toHaveLength(0);

    await notify(trust(root, true));
    await vi.advanceTimersByTimeAsync(600);
    expect(pending).toHaveLength(1);
  });

  it("honours a loss while restoring the owner's remote session without dropping its route", async () => {
    const snapshot = deferred<RemoteSession>();
    currentRemote.mockReturnValue(snapshot.promise);
    start();
    await vi.waitFor(() => expect(currentRemote).toHaveBeenCalledOnce());
    await notify(lost(remote.host));
    snapshot.resolve(remote);
    await openPane();
    await vi.advanceTimersByTimeAsync(600);
    expect(pending).toHaveLength(0);
    expect(invokeRemote).toHaveBeenCalledWith("project_current");
    expect(hasInvokeRoute()).toBe(true);
  });

  it("does not install a route from a remote snapshot that resolves after disposal", async () => {
    const snapshot = deferred<RemoteSession>();
    currentRemote.mockReturnValue(snapshot.promise);
    start();
    await vi.waitFor(() => expect(currentRemote).toHaveBeenCalledOnce());
    stopWindow?.();
    stopWindow = undefined;
    snapshot.resolve(remote);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasInvokeRoute()).toBe(false);
    expect(currentProject).not.toHaveBeenCalled();
  });
});
