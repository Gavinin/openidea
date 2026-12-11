import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginInfo, ProjectInfo, RemoteSession } from "@/bindings";
import { setContext } from "@/platform/context";
import { BackgroundTasksHost, StatusBar, TaskStatus } from "@/workbench/StatusBar";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { ProgressSlot, provideProgressRenderer, registerStatusItem } from "@/workbench/contributions";
import { removeTask, upsertTask, useTasks } from "@/workbench/tasks";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePlugins } from "../store";
import { FRAME_TAG } from "../views/frame";
import { ProgressSkin, projectProgressBar } from "../views/progressBar";
import { deliverViewMessage } from "../views/viewStore";

const disposers: (() => void)[] = [];
let offRenderer: () => void;
beforeEach(() => {
  const project = useProject.getState();
  const remote = useRemote.getState();
  const { plugins } = usePlugins.getState();
  offRenderer = provideProgressRenderer(ProgressSkin);
  disposers.push(
    offRenderer,
    () => useProject.setState(project, true),
    () => useRemote.setState(remote, true),
    () => usePlugins.setState({ plugins }),
  );
});
afterEach(() => {
  cleanup();
  disposers.splice(0).forEach((dispose) => dispose());
  useTasks.setState({ tasks: [] });
  setPluginsBackend(null);
  vi.restoreAllMocks();
});

const decl = { id: "runner", web: "web/index.html", width: 120, height: 20 };
const task = { id: "index", title: "Indexing", message: null, fraction: null, done: false };

function frameMessage(frame: HTMLIFrameElement, message: object) {
  window.dispatchEvent(
    new MessageEvent("message", { source: frame.contentWindow, data: { tag: FRAME_TAG, ...message } }),
  );
}

function post(frame: HTMLIFrameElement, op: string, call: number, args?: object) {
  frameMessage(frame, { op, call, args });
}

function loadDocument(frame: HTMLIFrameElement): { version: number; port: MessagePort } {
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  fireEvent.load(frame);
  const call = receive.mock.calls.findLast(([message]) => "progressDocument" in message);
  receive.mockRestore();
  const version = call?.[0].progressDocument;
  const port: MessagePort = call?.at(2)?.[0];
  expect(version).toEqual(expect.any(Number));
  expect(port).toBeInstanceOf(MessagePort);
  disposers.push(() => port.close());
  return { version, port };
}

function setFrameReady(frame: HTMLIFrameElement, documentVersion: number, ready = true) {
  act(() => post(frame, "progress.ready", 1, { documentVersion, ready }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

it("restores native progress when readiness is withdrawn or the active document leaves", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(projectProgressBar("skin.status", decl));
  upsertTask({ ...task, fraction: 0.42 });
  const { container } = render(<TaskStatus />);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.hasAttribute("inert")).toBe(true);
  const bar = () => screen.getByRole("progressbar", { name: task.title });
  const first = loadDocument(frame);
  setFrameReady(frame, first.version);
  expect(bar().contains(frame)).toBe(true);
  setFrameReady(frame, first.version, false);
  expect(bar().contains(frame)).toBe(false);
  expect(bar().getAttribute("aria-valuenow")).toBe("42");
  setFrameReady(frame, first.version);
  expect(bar().contains(frame)).toBe(true);
  first.port.postMessage(null);
  await waitFor(() => expect(bar().contains(frame)).toBe(false));
  setFrameReady(frame, first.version);
  expect(bar().contains(frame)).toBe(false);

  const second = loadDocument(frame);
  setFrameReady(frame, first.version);
  expect(bar().contains(frame)).toBe(false);
  setFrameReady(frame, second.version);
  expect(bar().contains(frame)).toBe(true);
});

it("does not load a new skin during project opening or in Restricted Mode", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  useProject.setState({ openingPath: "/new-project" });
  const { container } = render(<TaskStatus />);
  act(() => upsertTask(task));
  act(() => {
    disposers.push(projectProgressBar("skin.first", decl));
  });
  expect(screen.getByRole("progressbar", { name: task.title })).toBeTruthy();
  expect(container.querySelector("iframe")).toBeNull();
  expect(webPageUrl).not.toHaveBeenCalled();

  act(() => useProject.setState({ openingPath: null, project: { trusted: false } as ProjectInfo }));
  expect(screen.getByRole("progressbar", { name: task.title })).toBeTruthy();
  expect(container.querySelector("iframe")).toBeNull();
  expect(webPageUrl).not.toHaveBeenCalled();

  act(() => useProject.setState({ project: null }));
  await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
});

it("keeps the ready frame across project opening and resyncs the current task on return", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(projectProgressBar("skin.first", decl));
  upsertTask(task);
  const { container } = render(<TaskStatus />);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  setFrameReady(frame, loadDocument(frame).version);
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  const bar = () => screen.getByRole("progressbar", { name: task.title });
  expect(bar().contains(frame)).toBe(true);

  act(() => useProject.setState({ openingPath: "/new-project" }));
  expect(container.querySelector("iframe")).toBe(frame);
  expect(bar().contains(frame)).toBe(false);
  expect(frame.parentElement?.getAttribute("aria-hidden")).toBe("true");
  const updated = { ...task, fraction: 0.67 };
  await act(async () => {
    upsertTask(updated);
    post(frame, "progress.get", 2);
    await new Promise(requestAnimationFrame);
  });
  expect(receive).toHaveBeenCalledWith({ tag: FRAME_TAG, reply: 2, value: null }, "*", []);
  expect(receive.mock.calls.filter(([message]) => "progress" in message)).toHaveLength(0);
  expect(bar().getAttribute("aria-valuenow")).toBe("67");

  act(() =>
    useProject.setState({ openingPath: null, project: { root: "/new-project", trusted: true } as ProjectInfo }),
  );
  expect(container.querySelector("iframe")).toBe(frame);
  expect(bar().contains(frame)).toBe(true);
  expect(webPageUrl).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(receive).toHaveBeenCalledWith(
      { tag: FRAME_TAG, progress: { title: task.title, message: null, fraction: 0.67, done: false } },
      "*",
      [],
    ),
  );
  act(() => useProject.setState({ project: { trusted: false } as ProjectInfo }));
  expect(container.querySelector("iframe")).toBeNull();
  expect(bar().getAttribute("aria-valuenow")).toBe("67");
});

it.each(["during", "just before"])(
  "does not mount an iframe from a URL that resolves %s project opening",
  async (timing) => {
    const pending = deferred<string>();
    const webPageUrl = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue("about:blank");
    setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
    disposers.push(projectProgressBar("skin.first", decl));
    upsertTask(task);
    const { container } = render(<TaskStatus />);
    expect(webPageUrl).toHaveBeenCalledTimes(1);
    await act(async () => {
      if (timing === "just before") {
        pending.resolve("about:blank#previous");
        await pending.promise;
      }
      useProject.setState({ openingPath: "/new-project" });
      if (timing === "during") pending.resolve("about:blank#previous");
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(webPageUrl).toHaveBeenCalledTimes(1);

    act(() => useProject.setState({ openingPath: null }));
    await waitFor(() =>
      expect(container.querySelector("iframe")?.getAttribute("src")).toBe("about:blank?openidea=progress"),
    );
    expect(webPageUrl).toHaveBeenCalledTimes(2);
  },
);

it("drops view messages during opening and invalidates sends already waiting for the event channel", async () => {
  const pluginId = "skin.first";
  const pending = deferred<boolean>();
  const eventsReady = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(pending.promise).mockResolvedValue(true);
  const viewEvent = vi.fn(async () => {});
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    webPageUrl: async () => "about:blank",
    eventsReady,
    viewEvent,
  });
  usePlugins.setState({ plugins: [{ id: pluginId, hasCode: true } as PluginInfo] });
  disposers.push(projectProgressBar(pluginId, decl));
  upsertTask(task);
  const { container } = render(<TaskStatus />);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  loadDocument(frame);
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  const textReceived = () =>
    receive.mock.calls.flatMap(([message]) => (typeof message.text === "string" ? [message.text] : []));

  deliverViewMessage(pluginId, decl.id, "before opening");
  expect(textReceived()).toEqual(["before opening"]);
  frameMessage(frame, { text: "waiting to send" });
  expect(eventsReady).toHaveBeenCalledOnce();

  act(() => useProject.setState({ openingPath: "/new-project" }));
  deliverViewMessage(pluginId, decl.id, "while opening");
  frameMessage(frame, { text: "do not send" });
  expect(textReceived()).toEqual(["before opening"]);
  expect(eventsReady).toHaveBeenCalledOnce();

  act(() => useProject.setState({ openingPath: null }));
  await act(async () => pending.resolve(true));
  expect(viewEvent).not.toHaveBeenCalled();
  expect(container.querySelector("iframe")).toBe(frame);

  deliverViewMessage(pluginId, decl.id, "after opening");
  expect(textReceived()).toEqual(["before opening", "after opening"]);
  frameMessage(frame, { text: "send now" });
  await waitFor(() => expect(viewEvent).toHaveBeenCalledOnce());
  expect(viewEvent).toHaveBeenCalledWith(pluginId, decl.id, { kind: "message", text: "send now" }, null, undefined);
});

it.each(["backend session", "winning registration", "task lifetime"])(
  "discards a suspended frame if the %s ends or changes",
  async (boundary) => {
    const webPageUrl = vi.fn(async () => "about:blank");
    setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
    const session: RemoteSession = {
      target: { kind: "ssh", config: "dev" },
      root: "/same",
      host: "dev",
      os: "linux",
      commands: [],
    };
    useRemote.setState({ session });
    const off = projectProgressBar("skin.first", decl);
    // A new registration can have the same ID and URL as the skin it replaces.
    disposers.push(off, projectProgressBar("skin.first", decl));
    upsertTask(task);
    const { container } = render(<TaskStatus />);
    const getFrame = () => container.querySelector("iframe");
    const frame = await waitFor(() => {
      expect(getFrame()).not.toBeNull();
      return getFrame()!;
    });
    setFrameReady(frame, loadDocument(frame).version);
    act(() => useProject.setState({ openingPath: "/same" }));
    expect(getFrame()).toBe(frame);

    act(() => {
      if (boundary === "backend session") useRemote.setState({ session: { ...session } });
      if (boundary === "winning registration") off();
      if (boundary === "task lifetime") removeTask(task.id);
    });
    expect(getFrame()).toBeNull();
    expect(webPageUrl).toHaveBeenCalledOnce();

    act(() => {
      useProject.setState({ openingPath: null });
      if (boundary === "task lifetime") upsertTask(task);
    });
    await waitFor(() => expect(getFrame()?.parentElement?.dataset.ready).toBe("false"));
    expect(getFrame()).not.toBe(frame);
    expect(webPageUrl).toHaveBeenCalledTimes(2);
  },
);

it("warns on a second renderer registration and isolates disposers even for the same component", () => {
  offRenderer();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const Renderer = () => <span>Skin indicator</span>;
  const first = provideProgressRenderer(Renderer);
  const second = provideProgressRenderer(Renderer);
  disposers.push(first, second);
  expect(warn).toHaveBeenCalledExactlyOnceWith("progress renderer is already registered");

  render(<ProgressSlot snapshot={task} fallback={<span>Native indicator</span>} />);
  act(first);
  expect(screen.getByText("Skin indicator")).toBeTruthy();
  act(second);
  expect(screen.queryByText("Skin indicator")).toBeNull();
  expect(screen.getByText("Native indicator")).toBeTruthy();
});

it("keeps native progress until the frame is ready, then follows the task and preserves the popup", async () => {
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  disposers.push(projectProgressBar("skin.first", decl));
  const { container } = render(
    <>
      <TaskStatus />
      <BackgroundTasksHost />
    </>,
  );
  expect(webPageUrl).not.toHaveBeenCalled();
  expect(screen.queryByRole("progressbar")).toBeNull();

  act(() => upsertTask(task));
  const bar = () => screen.getByRole("progressbar", { name: task.title });
  expect(bar().hasAttribute("aria-valuenow")).toBe(false);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  const loaded = loadDocument(frame);
  expect(frame.getAttribute("src")).toContain("openidea=progress");
  expect(bar().contains(frame)).toBe(false);
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  act(() => post(frame, "progress.get", 1));
  await waitFor(() =>
    expect(receive).toHaveBeenCalledWith(
      {
        tag: FRAME_TAG,
        reply: 1,
        value: { title: task.title, message: null, fraction: null, done: false },
      },
      "*",
      [],
    ),
  );
  setFrameReady(frame, loaded.version);
  expect(bar().contains(frame)).toBe(true);

  act(() => {
    upsertTask({ ...task, fraction: 0.25 });
    upsertTask({ ...task, fraction: 2 });
  });
  expect(bar().getAttribute("aria-valuenow")).toBe("100");
  await waitFor(() =>
    expect(receive.mock.calls.filter(([m]) => "progress" in m)).toEqual([
      [{ tag: FRAME_TAG, progress: { title: task.title, message: null, fraction: 1, done: false } }, "*", []],
    ]),
  );
  fireEvent.click(screen.getByRole("button", { name: "Background tasks: Indexing" }));
  expect(screen.getByRole("heading", { name: "Background Tasks" })).toBeTruthy();
  act(() => removeTask(task.id));
  expect(container.querySelector("iframe")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("keeps native progress on load failure and tries the next skin after removal", async () => {
  const webPageUrl = vi.fn(async (pluginId: string) => {
    if (pluginId === "skin.first") throw new Error("missing page");
    return "about:blank";
  });
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  const off = projectProgressBar("skin.first", decl);
  disposers.push(off, projectProgressBar("skin.second", decl));
  upsertTask({ ...task, fraction: 0.42 });
  const { container } = render(<TaskStatus />);
  await waitFor(() => expect(webPageUrl).toHaveBeenCalledTimes(1));
  expect(container.querySelector("iframe")).toBeNull();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");
  act(off);
  await waitFor(() => expect(container.querySelector("iframe")?.dataset.pluginWebview).toBe("skin.second"));
});

it("delivers the settled task after get sees an intermediate update", async () => {
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  disposers.push(projectProgressBar("skin.first", decl));
  upsertTask(task);
  const { container } = render(<TaskStatus />);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  act(() => {
    upsertTask({ ...task, fraction: 0.25 });
    post(frame, "progress.get", 1);
    upsertTask(task);
  });
  await waitFor(() => {
    expect(receive).toHaveBeenCalledWith(
      { tag: FRAME_TAG, reply: 1, value: { title: task.title, message: null, fraction: 0.25, done: false } },
      "*",
      [],
    );
    expect(receive).toHaveBeenCalledWith(
      { tag: FRAME_TAG, progress: { title: task.title, message: null, fraction: null, done: false } },
      "*",
      [],
    );
  });
});

it("retains registration order when a skin becomes eligible again", async () => {
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  const when = "plugin.skin.first.showing";
  setContext(when, false);
  disposers.push(projectProgressBar("skin.first", { ...decl, when }), projectProgressBar("skin.second", decl), () =>
    setContext(when, false),
  );
  upsertTask(task);
  const { container } = render(<TaskStatus />);
  const selected = () => container.querySelector("iframe")?.dataset.pluginWebview;
  await waitFor(() => expect(selected()).toBe("skin.second"));
  act(() => setContext(when, true));
  await waitFor(() => expect(selected()).toBe("skin.first"));
  act(() => setContext(when, false));
  await waitFor(() => expect(selected()).toBe("skin.second"));
  act(() => setContext(when, true));
  await waitFor(() => expect(selected()).toBe("skin.first"));
});

it("waits for the new frame when the status widget moves into and out of overflow", async () => {
  let resize: (() => void) | undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        resize ??= cb;
      }
      observe() {}
      disconnect() {}
    },
  );
  disposers.push(() => vi.unstubAllGlobals());
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const width = this.dataset.statusItem ? 150 : 0;
    return { width, height: 20, top: 0, bottom: 20, left: 0, right: width } as DOMRect;
  });
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  disposers.push(
    projectProgressBar("skin.first", decl),
    registerStatusItem({ id: "workbench.tasks", align: "right", priority: 0, component: TaskStatus }),
  );
  upsertTask(task);
  render(<StatusBar />);
  act(() => resize?.());
  const getFrame = () => document.querySelector<HTMLIFrameElement>("iframe");
  const waitForFrame = () =>
    waitFor(() => {
      const frame = getFrame();
      expect(frame).not.toBeNull();
      return frame!;
    });
  const hidden = await waitForFrame();
  setFrameReady(hidden, loadDocument(hidden).version);
  expect(hidden.parentElement?.dataset.ready).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  const popup = screen.getByRole("dialog", { name: "Show more" });
  const moved = await waitForFrame();
  expect(moved).not.toBe(hidden);
  expect(popup.contains(moved)).toBe(true);
  const loaded = loadDocument(moved);
  expect(moved.parentElement?.dataset.ready).toBe("false");
  expect(popup.querySelector("[role=progressbar]")?.contains(moved)).toBe(false);
  setFrameReady(moved, loaded.version);
  expect(moved.parentElement?.dataset.ready).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  const returned = await waitForFrame();
  expect(returned).not.toBe(moved);
  expect(returned.parentElement?.dataset.ready).toBe("false");
});

it("sends live changes to the IDE reduce-motion preference", async () => {
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  disposers.push(projectProgressBar("skin.first", decl));
  upsertTask(task);
  const { container } = render(<TaskStatus />);
  const frame = await waitFor(() => {
    const node = container.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  const receive = vi.spyOn(frame.contentWindow!, "postMessage");
  const root = document.documentElement;
  disposers.push(() => root.removeAttribute("data-reduce-motion"));
  for (const reduce of [true, false]) {
    root.toggleAttribute("data-reduce-motion", reduce);
    await waitFor(() =>
      expect(receive).toHaveBeenLastCalledWith(
        expect.objectContaining({
          theme: expect.objectContaining({
            vars: expect.objectContaining({ "--openidea-reduce-motion": reduce ? "1" : "0" }),
          }),
        }),
        "*",
        [],
      ),
    );
  }
});
