import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IdeEditorContext } from "@t3tools/contracts/embeddedIde";
import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";

const noopStorage: StateStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

const safeLocalStorage = (): StateStorage =>
  typeof globalThis.localStorage?.getItem === "function" &&
  typeof globalThis.localStorage?.setItem === "function"
    ? globalThis.localStorage
    : noopStorage;

const MAX_CACHED_WORKSPACES = 5;
const DEFAULT_IDE_WIDTH_PERCENT = 62;
const MIN_IDE_WIDTH_PERCENT = 28;
const MAX_IDE_WIDTH_PERCENT = 80;

export interface CachedIdeWorkspace {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly folderPath: string;
  readonly lastUsedAt: number;
}

export function ideWorkspaceKey(environmentId: EnvironmentId, folderPath: string): string {
  return `${environmentId}::${folderPath}`;
}

export function clampIdeWidthPercent(percent: number): number {
  if (!Number.isFinite(percent)) return DEFAULT_IDE_WIDTH_PERCENT;
  return Math.min(MAX_IDE_WIDTH_PERCENT, Math.max(MIN_IDE_WIDTH_PERCENT, Math.round(percent)));
}

interface EmbeddedIdeStoreState {
  isOpen: boolean;
  ideWidthPercent: number;
  activeKey: string | null;
  workspaces: ReadonlyArray<CachedIdeWorkspace>;
  includeIdeContext: boolean;
  bridgeConnected: boolean;
  editorContext: IdeEditorContext | null;
  editorContextEnvironmentId: EnvironmentId | null;
  openWorkspace: (environmentId: EnvironmentId, folderPath: string) => void;
  toggleWorkspace: (environmentId: EnvironmentId, folderPath: string) => void;
  syncActiveWorkspace: (environmentId: EnvironmentId, folderPath: string) => void;
  close: () => void;
  setIdeWidthPercent: (percent: number) => void;
  resetIdeWidthPercent: () => void;
  evictWorkspace: (key: string) => void;
  setIncludeIdeContext: (include: boolean) => void;
  setBridgeState: (input: {
    readonly environmentId: EnvironmentId | null;
    readonly connected: boolean;
    readonly context: IdeEditorContext | null;
  }) => void;
}

function upsertLruWorkspace(
  workspaces: ReadonlyArray<CachedIdeWorkspace>,
  environmentId: EnvironmentId,
  folderPath: string,
): { readonly key: string; readonly next: ReadonlyArray<CachedIdeWorkspace> } {
  const key = ideWorkspaceKey(environmentId, folderPath);
  const now = Date.now();
  const existing = workspaces.find((entry) => entry.key === key);
  if (existing) {
    return {
      key,
      next: workspaces.map((entry) => (entry.key === key ? { ...entry, lastUsedAt: now } : entry)),
    };
  }
  const appended: CachedIdeWorkspace[] = [
    ...workspaces,
    { key, environmentId, folderPath, lastUsedAt: now },
  ];
  if (appended.length <= MAX_CACHED_WORKSPACES) {
    return { key, next: appended };
  }
  // Evict the least-recently-used workspace while preserving stable array positions for mounted views.
  let oldestIndex = 0;
  for (let i = 1; i < appended.length; i += 1) {
    if ((appended[i]?.lastUsedAt ?? 0) < (appended[oldestIndex]?.lastUsedAt ?? 0)) {
      oldestIndex = i;
    }
  }
  appended.splice(oldestIndex, 1);
  return { key, next: appended };
}

export const useEmbeddedIdeStore = create<EmbeddedIdeStoreState>()(
  persist(
    (set, get) => ({
      isOpen: false,
      ideWidthPercent: DEFAULT_IDE_WIDTH_PERCENT,
      activeKey: null,
      workspaces: [],
      includeIdeContext: true,
      bridgeConnected: false,
      editorContext: null,
      editorContextEnvironmentId: null,
      openWorkspace: (environmentId, folderPath) => {
        const trimmed = folderPath.trim();
        if (trimmed.length === 0) return;
        const { key, next } = upsertLruWorkspace(get().workspaces, environmentId, trimmed);
        set({ isOpen: true, activeKey: key, workspaces: next });
      },
      toggleWorkspace: (environmentId, folderPath) => {
        const trimmed = folderPath.trim();
        if (trimmed.length === 0) return;
        const state = get();
        const key = ideWorkspaceKey(environmentId, trimmed);
        if (state.isOpen && state.activeKey === key) {
          set({ isOpen: false });
          return;
        }
        const { next } = upsertLruWorkspace(state.workspaces, environmentId, trimmed);
        set({ isOpen: true, activeKey: key, workspaces: next });
      },
      syncActiveWorkspace: (environmentId, folderPath) => {
        const trimmed = folderPath.trim();
        if (trimmed.length === 0) return;
        const state = get();
        if (!state.isOpen) return;
        const key = ideWorkspaceKey(environmentId, trimmed);
        if (state.activeKey === key) return;
        const { next } = upsertLruWorkspace(state.workspaces, environmentId, trimmed);
        set({ activeKey: key, workspaces: next });
      },
      close: () => set({ isOpen: false }),
      setIdeWidthPercent: (percent) => set({ ideWidthPercent: clampIdeWidthPercent(percent) }),
      resetIdeWidthPercent: () => set({ ideWidthPercent: DEFAULT_IDE_WIDTH_PERCENT }),
      evictWorkspace: (key) => {
        const state = get();
        const next = state.workspaces.filter((entry) => entry.key !== key);
        const activeKey = state.activeKey === key ? (next.at(-1)?.key ?? null) : state.activeKey;
        set({
          workspaces: next,
          activeKey,
          isOpen: activeKey !== null && state.isOpen,
        });
      },
      setIncludeIdeContext: (include) => set({ includeIdeContext: include }),
      setBridgeState: ({ environmentId, connected, context }) =>
        set({
          editorContextEnvironmentId: environmentId,
          bridgeConnected: connected,
          editorContext: context,
        }),
    }),
    {
      name: "t3code:embedded-ide:v1",
      storage: createJSONStorage(safeLocalStorage),
      partialize: (state) => ({
        ideWidthPercent: state.ideWidthPercent,
        includeIdeContext: state.includeIdeContext,
      }),
    },
  ),
);
