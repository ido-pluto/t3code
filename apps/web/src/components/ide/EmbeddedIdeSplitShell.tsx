import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EmbeddedIdeAdapterId } from "@t3tools/contracts/embeddedIde";
import { useGT } from "gt-react";
import { Code2Icon, FileCode2Icon, FolderIcon, RefreshCwIcon, XIcon } from "lucide-react";
import {
  memo,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { tunnelsEnvironmentLoopback } from "../../browser/browserTargetResolver";
import { usePreviewWebviewConfig } from "../../browser/previewWebviewConfigState";
import { environmentCatalog } from "../../connection/catalog";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  ensureEmbeddedIdeFrameUrl,
  fetchEmbeddedIdeContext,
  fetchIdeDirectorySuggestions,
} from "./embeddedIdeAccess";
import { type CachedIdeWorkspace, useEmbeddedIdeStore } from "./embeddedIdeStore";

const EMBEDDED_IDE_WEBVIEW_PROFILE_ID = "embedded-ide";

interface WorkspaceFrameState {
  readonly status: "loading" | "ready" | "error";
  readonly url: string | null;
  readonly tunnelUrl: string | null;
  readonly error: string | null;
}

interface EmbeddedIdeWebviewElement extends HTMLElement {
  src: string;
  partition: string;
  webpreferences?: string;
}

interface WebviewDidFailLoadEvent extends Event {
  readonly errorCode?: number;
  readonly errorDescription?: string;
  readonly isMainFrame?: boolean;
}

/**
 * Renders remote VS Code inside a dedicated Electron `<webview>` whose partition routes
 * `127.0.0.1` traffic through T3 Code's authenticated `/api/preview/tunnel`. This guarantees a
 * first-party Secure Context over Tailscale HTTP, LAN, SSH, and T3 Connect Relay alike.
 */
const EmbeddedIdeTunnelWebview = memo(function EmbeddedIdeTunnelWebview({
  environmentId,
  src,
  title,
  onLoadError,
}: {
  readonly environmentId: EnvironmentId;
  readonly src: string;
  readonly title: string;
  readonly onLoadError: (message: string) => void;
}) {
  const gt = useGT();
  const webviewConfig = usePreviewWebviewConfig(environmentId, EMBEDDED_IDE_WEBVIEW_PROFILE_ID);
  const onLoadErrorStable = useStableCallback(onLoadError);

  const attachWebviewRef = useStableCallback((rawNode: HTMLElement | null) => {
    const node = rawNode as EmbeddedIdeWebviewElement | null;
    if (!node) return;
    const handleDidFailLoad = (rawEvent: Event) => {
      const event = rawEvent as WebviewDidFailLoadEvent;
      // Ignore subframe aborts and normal navigations (-3 = ERR_ABORTED).
      if (event.isMainFrame === false || event.errorCode === -3) return;
      const detail = event.errorDescription || `Error ${event.errorCode ?? "unknown"}`;
      onLoadErrorStable(
        `Embedded VS Code could not connect through the remote tunnel (${detail}). Ensure Preview Tunnel is enabled on the remote environment.`,
      );
    };
    node.addEventListener("did-fail-load", handleDidFailLoad);
    return () => {
      node.removeEventListener("did-fail-load", handleDidFailLoad);
    };
  });

  if (webviewConfig === null) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <Code2Icon className="size-7 animate-pulse text-muted-foreground" />
        <p className="text-xs text-muted-foreground">{gt`Starting embedded VS Code…`}</p>
      </div>
    );
  }

  return (
    <webview
      ref={attachWebviewRef}
      // Electron requires allowpopups at element attachment for OAuth sign-in / Settings Sync.
      {...({ allowpopups: "true" } as unknown as { readonly allowpopups?: boolean })}
      src={src}
      partition={webviewConfig.partition}
      webpreferences={webviewConfig.webPreferences}
      aria-label={title}
      className="h-full w-full flex-1 border-0 bg-background"
    />
  );
});

const EmbeddedIdePathInput = memo(function EmbeddedIdePathInput({
  environmentId,
  folderPath,
  onNavigateFolder,
}: {
  readonly environmentId: EnvironmentId;
  readonly folderPath: string;
  readonly onNavigateFolder: (nextPath: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(folderPath);
  const [focused, setFocused] = useState(false);
  const [suggestions, setSuggestions] = useState<ReadonlyArray<string>>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const blurTimerRef = useRef<number | null>(null);

  const displayedValue = focused ? draft : folderPath;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches remote/local filesystem directory completions while the path input is focused
  useEffect(() => {
    if (!focused) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void fetchIdeDirectorySuggestions({ environmentId, prefix: draft })
        .then((next) => {
          if (!cancelled) {
            setSuggestions(next);
            setSelectedIndex(0);
          }
        })
        .catch(() => {
          if (!cancelled) setSuggestions([]);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [draft, environmentId, focused]);

  const commitPath = (targetPath: string) => {
    const trimmed = targetPath.trim().replace(/\/+$/u, "") || "/";
    setFocused(false);
    setSuggestions([]);
    if (trimmed.length > 0 && trimmed !== folderPath) {
      onNavigateFolder(trimmed);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      if (suggestions.length > 0) {
        event.preventDefault();
        setSelectedIndex((idx) => (idx + 1) % suggestions.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      if (suggestions.length > 0) {
        event.preventDefault();
        setSelectedIndex((idx) => (idx - 1 + suggestions.length) % suggestions.length);
      }
      return;
    }
    if (event.key === "Tab" && suggestions.length > 0) {
      event.preventDefault();
      const chosen = suggestions[selectedIndex] ?? suggestions[0];
      if (chosen) setDraft(`${chosen}/`);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const chosen =
        suggestions.length > 0 && draft.endsWith("/")
          ? (suggestions[selectedIndex] ?? draft)
          : draft;
      commitPath(chosen);
      event.currentTarget.blur();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setDraft(folderPath);
      setFocused(false);
      setSuggestions([]);
      event.currentTarget.blur();
    }
  };

  return (
    <div className="relative flex min-w-0 flex-1 items-center">
      <input
        type="text"
        dir="ltr"
        value={displayedValue}
        aria-label={gt`Embedded VS Code workspace path`}
        spellCheck={false}
        autoComplete="off"
        onFocus={() => {
          if (blurTimerRef.current !== null) {
            window.clearTimeout(blurTimerRef.current);
            blurTimerRef.current = null;
          }
          setDraft(folderPath);
          setFocused(true);
        }}
        onBlur={() => {
          blurTimerRef.current = window.setTimeout(() => {
            setFocused(false);
            setSuggestions([]);
          }, 140);
        }}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        className="w-full min-w-0 truncate rounded-md border border-transparent bg-transparent px-1.5 py-0.5 font-mono text-xs text-muted-foreground outline-none transition-colors hover:border-border/70 focus:border-ring focus:bg-background focus:text-foreground"
      />
      {focused && suggestions.length > 0 ? (
        <div
          role="listbox"
          aria-label={gt`Directory suggestions`}
          className="absolute top-full left-0 z-50 mt-1 max-h-60 w-full min-w-64 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-lg"
        >
          {suggestions.map((suggestion, index) => (
            <button
              key={suggestion}
              type="button"
              role="option"
              aria-selected={index === selectedIndex}
              onMouseDown={(event) => {
                event.preventDefault();
                commitPath(suggestion);
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left font-mono text-xs",
                index === selectedIndex
                  ? "bg-accent text-accent-foreground"
                  : "text-popover-foreground hover:bg-accent/60",
              )}
              dir="ltr"
            >
              <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{suggestion}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
});

const EmbeddedIdeWorkspaceFrame = memo(function EmbeddedIdeWorkspaceFrame({
  workspace,
  adapter,
  active,
  onRetry,
}: {
  readonly workspace: CachedIdeWorkspace;
  readonly adapter: EmbeddedIdeAdapterId;
  readonly active: boolean;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const target = catalog.entries.get(workspace.environmentId)?.target;
  const usesRemoteTunnel = isElectron && tunnelsEnvironmentLoopback(target);
  const [state, setState] = useState<WorkspaceFrameState>({
    status: "loading",
    url: null,
    tunnelUrl: null,
    error: null,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures the environment's embedded IDE server process is running and resolves its authenticated proxy URL on mount
  useEffect(() => {
    let cancelled = false;
    void ensureEmbeddedIdeFrameUrl({
      environmentId: workspace.environmentId,
      adapter,
      folderPath: workspace.folderPath,
    })
      .then((resolved) => {
        if (!cancelled) {
          setState({
            status: "ready",
            url: resolved.url,
            tunnelUrl: resolved.tunnelUrl,
            error: null,
          });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({
            status: "error",
            url: null,
            tunnelUrl: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [adapter, workspace.environmentId, workspace.folderPath]);

  const title = gt`Embedded VS Code: ${{ folder: workspace.folderPath }}`;

  return (
    <div
      className={cn(
        "absolute inset-0 flex h-full w-full min-h-0 min-w-0 flex-1 flex-col",
        !active && "invisible pointer-events-none",
      )}
      aria-hidden={!active}
    >
      {state.status === "ready" && usesRemoteTunnel && state.tunnelUrl !== null ? (
        <EmbeddedIdeTunnelWebview
          environmentId={workspace.environmentId}
          src={state.tunnelUrl}
          title={title}
          onLoadError={(message) =>
            setState((prev) => ({ ...prev, status: "error", error: message }))
          }
        />
      ) : state.status === "ready" && state.url !== null ? (
        // oxlint-disable-next-line react/iframe-missing-sandbox -- VS Code serve-web requires scripts, WebSockets, IndexedDB, and cookies on its authenticated proxy origin
        <iframe
          src={state.url}
          title={title}
          className="h-full w-full flex-1 border-0 bg-background"
          allow="clipboard-read; clipboard-write"
        />
      ) : state.status === "error" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <Code2Icon className="size-8 text-muted-foreground" />
          <div className="max-w-md space-y-1">
            <p className="text-sm font-medium text-foreground">
              {gt`Could not start embedded VS Code`}
            </p>
            <p className="text-xs text-muted-foreground">{state.error}</p>
          </div>
          <Button size="sm" variant="outline" onClick={onRetry}>
            {gt`Retry`}
          </Button>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <Code2Icon className="size-7 animate-pulse text-muted-foreground" />
          <p className="text-xs text-muted-foreground">{gt`Starting embedded VS Code…`}</p>
          <p className="max-w-md truncate font-mono text-2xs text-muted-foreground/80" dir="ltr">
            {workspace.folderPath}
          </p>
        </div>
      )}
    </div>
  );
});

export function EmbeddedIdeSplitShell({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  const enabled = useClientSettings((settings) => settings.embeddedIdeEnabled);
  const adapter = useClientSettings((settings) => settings.embeddedIdeAdapter);
  const isOpen = useEmbeddedIdeStore((state) => state.isOpen);
  const ideWidthPercent = useEmbeddedIdeStore((state) => state.ideWidthPercent);
  const activeKey = useEmbeddedIdeStore((state) => state.activeKey);
  const workspaces = useEmbeddedIdeStore((state) => state.workspaces);
  const includeIdeContext = useEmbeddedIdeStore((state) => state.includeIdeContext);
  const bridgeConnected = useEmbeddedIdeStore((state) => state.bridgeConnected);
  const editorContext = useEmbeddedIdeStore((state) => state.editorContext);
  const openWorkspace = useEmbeddedIdeStore((state) => state.openWorkspace);
  const close = useEmbeddedIdeStore((state) => state.close);
  const setIdeWidthPercent = useEmbeddedIdeStore((state) => state.setIdeWidthPercent);
  const resetIdeWidthPercent = useEmbeddedIdeStore((state) => state.resetIdeWidthPercent);
  const setIncludeIdeContext = useEmbeddedIdeStore((state) => state.setIncludeIdeContext);
  const setBridgeState = useEmbeddedIdeStore((state) => state.setBridgeState);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [reloadNonceByKey, setReloadNonceByKey] = useState<Readonly<Record<string, number>>>({});

  const activeWorkspace = workspaces.find((entry) => entry.key === activeKey) ?? null;
  const showIdePane = enabled && isOpen && activeWorkspace !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the embedded IDE bridge endpoint on a timer while the IDE pane is visible
  useEffect(() => {
    if (!showIdePane || !activeWorkspace) {
      setBridgeState({
        environmentId: null,
        connected: false,
        context: null,
      });
      return;
    }
    let cancelled = false;
    const poll = () => {
      void fetchEmbeddedIdeContext({
        environmentId: activeWorkspace.environmentId,
        workspacePath: activeWorkspace.folderPath,
      })
        .then((res) => {
          if (!cancelled) {
            setBridgeState({
              environmentId: activeWorkspace.environmentId,
              connected: res.connected,
              context: res.context,
            });
          }
        })
        .catch(() => {
          if (!cancelled) {
            setBridgeState({
              environmentId: activeWorkspace.environmentId,
              connected: false,
              context: null,
            });
          }
        });
    };
    poll();
    const timer = window.setInterval(poll, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeWorkspace, setBridgeState, showIdePane]);

  const contextLabel = (() => {
    if (!editorContext?.activeFile) return null;
    const fileLabel = editorContext.relativePath || editorContext.activeFile;
    if (!editorContext.selection) return fileLabel;
    const { startLine, endLine } = editorContext.selection;
    return startLine === endLine
      ? `${fileLabel}:${startLine}`
      : `${fileLabel}:${startLine}-${endLine}`;
  })();

  const bumpReload = (key: string) =>
    setReloadNonceByKey((prev) => ({
      ...prev,
      [key]: (prev[key] ?? 0) + 1,
    }));

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (!container) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);

    const onMove = (moveEvent: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((moveEvent.clientX - rect.left) / rect.width) * 100;
      setIdeWidthPercent(pct);
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  if (!enabled) {
    return <>{children}</>;
  }

  return (
    <div ref={containerRef} className="flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden">
      {workspaces.length > 0 ? (
        <section
          aria-label={gt`Embedded IDE`}
          className={cn(
            "relative flex min-h-0 min-w-0 shrink-0 flex-col border-r border-border bg-background",
            !showIdePane && "hidden",
          )}
          style={showIdePane ? { width: `${ideWidthPercent}%` } : undefined}
        >
          {activeWorkspace ? (
            <div
              className={cn(
                "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-border px-3",
                COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
              )}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <Code2Icon className="size-3.5 shrink-0 text-muted-foreground" />
                <EmbeddedIdePathInput
                  environmentId={activeWorkspace.environmentId}
                  folderPath={activeWorkspace.folderPath}
                  onNavigateFolder={(nextPath) =>
                    openWorkspace(activeWorkspace.environmentId, nextPath)
                  }
                />
                {bridgeConnected ? (
                  <SharedTooltipTrigger
                    render={
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-success"
                        aria-label={gt`IDE bridge connected`}
                      />
                    }
                    label={gt`IDE bridge connected`}
                    side="bottom"
                  />
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {contextLabel ? (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size="xs"
                        variant={includeIdeContext ? "secondary" : "ghost"}
                        aria-label={
                          includeIdeContext
                            ? gt`Active IDE context included in chat (click to disable)`
                            : gt`Active IDE context paused (click to include in chat)`
                        }
                        onClick={() => setIncludeIdeContext(!includeIdeContext)}
                      >
                        <span
                          className="flex max-w-44 items-center gap-1 font-mono text-2xs"
                          dir="ltr"
                        >
                          <FileCode2Icon className="size-3 shrink-0" />
                          <span className="truncate">{contextLabel}</span>
                        </span>
                      </Button>
                    }
                    label={
                      includeIdeContext
                        ? gt`Attached to next chat message (click to pause)`
                        : gt`IDE context paused (click to attach to chat)`
                    }
                    side="bottom"
                  />
                ) : null}
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Reload embedded VS Code`}
                      onClick={() => bumpReload(activeWorkspace.key)}
                    >
                      <RefreshCwIcon className="size-3.5" />
                    </Button>
                  }
                  label={gt`Reload embedded VS Code`}
                  side="bottom"
                />
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Close embedded VS Code`}
                      onClick={close}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  }
                  label={gt`Close embedded VS Code`}
                  side="bottom"
                />
              </div>
            </div>
          ) : null}

          <div className="relative flex min-h-0 min-w-0 flex-1">
            {workspaces.map((workspace) => {
              const nonce = reloadNonceByKey[workspace.key] ?? 0;
              return (
                <EmbeddedIdeWorkspaceFrame
                  key={`${workspace.key}:${nonce}`}
                  workspace={workspace}
                  adapter={adapter}
                  active={showIdePane && workspace.key === activeWorkspace?.key}
                  onRetry={() => bumpReload(workspace.key)}
                />
              );
            })}
            {dragging ? <div className="absolute inset-0 z-20 cursor-col-resize" /> : null}
          </div>
        </section>
      ) : null}

      {showIdePane ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={gt`Resize embedded IDE and chat`}
          tabIndex={0}
          onPointerDown={handleResizePointerDown}
          onDoubleClick={resetIdeWidthPercent}
          className={cn(
            "relative z-10 -mx-1 w-2 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-primary/25",
            dragging && "bg-primary/40",
          )}
        />
      ) : null}

      <div className="flex h-full min-h-0 min-w-[340px] flex-1 flex-col overflow-hidden">
        {children}
      </div>
    </div>
  );
}
