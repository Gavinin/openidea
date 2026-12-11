import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PluginInfo, RemoteSession } from "@/bindings";
import { evaluateWhen, useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import {
  provideProgressRenderer,
  registerProgressSkin,
  useProgressSkin,
  type ProgressSkinRegistration,
  type ProgressSlotProps,
  type ProgressSnapshot,
} from "@/workbench/contributions/tasks";
import { pluginsBackend } from "../backend";
import { defineUiPoint } from "../projection";
import { usePlugins } from "../store";
import { FRAME_TAG, frameTheme, frameThemeMessage } from "./frame";
import styles from "./progressBar.module.css";
import { onViewMessage } from "./viewStore";

interface ProgressBarDecl {
  id: string;
  width: number;
  height: number;
  when?: string | null;
}

interface SkinScope {
  skin: ProgressSkinRegistration;
  session: RemoteSession | null;
}

function skinActive(skin: ProgressSkinRegistration, session: RemoteSession | null) {
  const { project, openingPath } = useProject.getState();
  const remote = useRemote.getState();
  return (
    openingPath === null &&
    project?.trusted !== false &&
    remote.session === session &&
    remote.lost === null &&
    useProgressSkin.getState().skin === skin
  );
}

function sameProgress(a: ProgressSnapshot | null, b: ProgressSnapshot | null) {
  return a?.title === b?.title && a?.message === b?.message && a?.fraction === b?.fraction && a?.done === b?.done;
}

function ProgressFrame({
  skin,
  session,
  url,
  suspended,
  snapshot,
  source,
  fallback,
}: ProgressSlotProps & SkinScope & { url: string; suspended: boolean }) {
  const { pluginId, view, height } = skin;
  const frame = useRef<HTMLIFrameElement>(null);
  const latest = useRef(snapshot);
  const schedule = useRef<(() => void) | undefined>(undefined);
  const onLoad = useRef<(() => void) | undefined>(undefined);
  const documentVersion = useRef(0);
  const documentPort = useRef<MessagePort | null>(null);
  const [ready, setReady] = useState(false);
  const visible = ready && !suspended;
  const theme = useSyncExternalStore(subscribeTheme, themeKey, () => "");
  const postTheme = useCallback(() => {
    const t = frameTheme();
    t.vars["--openidea-reduce-motion"] = document.documentElement.hasAttribute("data-reduce-motion") ? "1" : "0";
    frame.current?.contentWindow?.postMessage(frameThemeMessage(t), "*", []);
  }, []);
  useEffect(postTheme, [theme, postTheme]);
  useLayoutEffect(() => () => documentPort.current?.close(), []);

  useLayoutEffect(() => {
    latest.current = snapshot;
    schedule.current?.();
  }, [snapshot]);

  useLayoutEffect(() => {
    const node = frame.current!;
    const post = (message: object, transfer: Transferable[] = []) =>
      node.contentWindow?.postMessage({ tag: FRAME_TAG, ...message }, "*", transfer);
    const get = () => (source ? source.get() : latest.current);
    const active = () => skinActive(skin, session);
    const canSend = () => active() && usePlugins.getState().plugins.some((p) => p.id === pluginId && p.hasCode);
    let previous: ProgressSnapshot | null | undefined;
    let tick: number | undefined;
    let live = true;
    let contextVersion = 0;
    const queueProgress = () => {
      if (!active() || tick !== undefined) return;
      tick = requestAnimationFrame(() => {
        tick = undefined;
        if (!active()) return;
        const next = get();
        if (previous !== undefined && sameProgress(next, previous)) return;
        previous = next;
        post({ progress: next });
      });
    };
    schedule.current = queueProgress;
    const offSource = source?.subscribe(queueProgress);
    const pending: string[] = [];
    const invalidateMessages = () => {
      contextVersion++;
      pending.length = 0;
    };
    const offProject = useProject.subscribe((s, prev) => {
      if (s.openingPath !== prev.openingPath || s.project !== prev.project) invalidateMessages();
      if (s.openingPath === null && prev.openingPath !== null) {
        previous = undefined;
        queueProgress();
      }
    });
    const offRemote = useRemote.subscribe((s, prev) => {
      if (s.session !== prev.session || s.lost !== prev.lost) invalidateMessages();
    });
    const offText = onViewMessage(
      pluginId,
      view,
      (text) => {
        if (!active()) return;
        if (documentVersion.current > 0) post({ text });
        else {
          if (pending.length >= 16) pending.shift();
          pending.push(text);
        }
      },
      { frame: true },
    );
    onLoad.current = () => {
      const version = ++documentVersion.current;
      setReady(false);
      previous = undefined;
      // The iframe's WindowProxy can change before the outgoing document's message arrives.
      const { port1, port2 } = new MessageChannel();
      documentPort.current?.close();
      documentPort.current = port1;
      port1.onmessage = () => {
        port1.close();
        if (documentVersion.current !== version) return;
        documentVersion.current++;
        setReady(false);
      };
      post({ progressDocument: version }, [port2]);
      postTheme();
      const queued = pending.splice(0);
      if (active()) for (const text of queued) post({ text });
      queueProgress();
    };
    const onMessage = (event: MessageEvent) => {
      if (!node.contentWindow || event.source !== node.contentWindow) return;
      const m = event.data as {
        tag?: unknown;
        call?: unknown;
        op?: unknown;
        args?: { ready?: unknown; documentVersion?: unknown };
        text?: unknown;
      } | null;
      if (m?.tag !== FRAME_TAG) return;
      if (typeof m.call === "number" && typeof m.op === "string") {
        if (m.op === "progress.get") {
          previous = active() ? get() : null;
          post({ reply: m.call, value: previous });
        } else if (m.op === "progress.ready") {
          if (!documentVersion.current || m.args?.documentVersion !== documentVersion.current) return;
          setReady(m.args.ready !== false);
          post({ reply: m.call, value: null });
        } else {
          post({ reply: m.call, error: "Request unavailable in a progress skin" });
        }
      } else if (typeof m.text === "string" && canSend()) {
        const backend = pluginsBackend();
        const { text } = m;
        const frameVersion = documentVersion.current;
        const version = contextVersion;
        void (async () => {
          if (backend.eventsReady && !(await backend.eventsReady())) return;
          if (!live || frameVersion !== documentVersion.current || version !== contextVersion || !canSend()) return;
          await backend.viewEvent(pluginId, view, { kind: "message", text }, null, undefined);
        })().catch(() => {});
      }
    };
    window.addEventListener("message", onMessage);
    const observer = new MutationObserver(postTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-motion"] });
    return () => {
      live = false;
      schedule.current = undefined;
      onLoad.current = undefined;
      window.removeEventListener("message", onMessage);
      observer.disconnect();
      offText();
      offProject();
      offRemote();
      offSource?.();
      if (tick !== undefined) cancelAnimationFrame(tick);
    };
  }, [skin, session, pluginId, view, source, postTheme]);

  return (
    <>
      {!visible && fallback}
      <span
        className={styles.skin}
        data-ready={ready}
        data-suspended={suspended ? "" : undefined}
        data-surface="status-bar"
        style={{ height, width: skin.width }}
        role={visible ? "progressbar" : undefined}
        aria-hidden={visible ? undefined : true}
        aria-label={visible ? snapshot.title : undefined}
        aria-valuemin={visible ? 0 : undefined}
        aria-valuemax={visible ? 100 : undefined}
        aria-valuenow={visible && snapshot.fraction !== null ? Math.round(snapshot.fraction * 100) : undefined}
      >
        <iframe
          ref={frame}
          className={styles.frame}
          data-plugin-webview={pluginId}
          title={view}
          sandbox="allow-scripts"
          inert
          aria-hidden="true"
          tabIndex={-1}
          src={`${url}${url.includes("?") ? "&" : "?"}openidea=progress`}
          onLoad={() => onLoad.current?.()}
        />
      </span>
    </>
  );
}

interface SkinPage {
  plugin: PluginInfo | undefined;
  url: string | null;
}

function SelectedSkin({ skin, session, suspended, ...props }: ProgressSlotProps & SkinScope & { suspended: boolean }) {
  const { pluginId, view, width } = skin;
  const plugin = usePlugins((s) => s.plugins.find((p) => p.id === pluginId));
  const [resolved, setResolved] = useState<SkinPage>();
  const [page, setPage] = useState<SkinPage>();
  if (resolved !== page) {
    // An opening transition can commit in the same batch as a URL lookup. Keep only the page already in use.
    if (suspended) setResolved(page);
    else setPage(resolved);
  }
  useEffect(() => {
    if (suspended || (page && page.plugin === plugin) || !skinActive(skin, session)) return;
    let live = true;
    const accept = (url: string | null) => {
      if (live && skinActive(skin, session)) setResolved({ plugin, url });
    };
    void pluginsBackend()
      .webPageUrl(pluginId, view)
      .then(accept, () => accept(null));
    return () => {
      live = false;
    };
  }, [skin, session, pluginId, view, plugin, page, suspended]);

  const url = page?.url;
  if (suspended && !url) return props.fallback;
  return (
    <span className={styles.slot} style={{ width }}>
      {url ? (
        <ProgressFrame key={url} skin={skin} session={session} url={url} suspended={suspended} {...props} />
      ) : (
        props.fallback
      )}
    </span>
  );
}

export function ProgressSkin(props: ProgressSlotProps) {
  const skin = useProgressSkin((s) => s.skin);
  const restricted = useProject((s) => s.project?.trusted === false);
  const suspended = useProject((s) => s.openingPath !== null);
  const session = useRemote((s) => s.session);
  const disconnected = useRemote((s) => s.lost !== null);
  const [scope, setScope] = useState({ skin, session, key: 0 });
  if (scope.skin !== skin || scope.session !== session) setScope({ skin, session, key: scope.key + 1 });
  if (!skin || restricted || disconnected) return props.fallback;
  return <SelectedSkin key={scope.key} skin={skin} session={session} suspended={suspended} {...props} />;
}

export function projectProgressBar(pluginId: string, decl: ProgressBarDecl): () => void {
  const eligible = () => evaluateWhen(decl.when ?? undefined);
  const skin = registerProgressSkin({ pluginId, view: decl.id, width: decl.width, height: decl.height }, eligible());
  const offContext = decl.when ? useContextKeys.subscribe(() => skin.setEligible(eligible())) : undefined;
  return () => {
    offContext?.();
    skin.dispose();
  };
}

export function defineProgressBarUiPoint(): () => void {
  const offPoint = defineUiPoint<ProgressBarDecl>("progressBar", {
    title: "Progress Bars",
    project: ({ pluginId, decl }) => projectProgressBar(pluginId, decl),
  });
  const offRenderer = provideProgressRenderer(ProgressSkin);
  return () => {
    offRenderer();
    offPoint();
  };
}
