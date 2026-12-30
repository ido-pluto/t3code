import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_EMBEDDED_IDE_KEEP_ALIVE_HOURS,
  DEFAULT_EMBEDDED_IDE_MIN_CACHED_WORKSPACES,
  MAX_EMBEDDED_IDE_CACHED_WORKSPACES,
  MAX_EMBEDDED_IDE_KEEP_ALIVE_HOURS,
  MIN_EMBEDDED_IDE_CACHED_WORKSPACES,
  MIN_EMBEDDED_IDE_KEEP_ALIVE_HOURS,
  type IdeEditorContext,
} from "@t3tools/contracts/embeddedIde";
import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";

import { getClientSettings } from "../../hooks/useSettings";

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

const HOUR_MS = 3_600_000;
const DEFAULT_IDE_WIDTH_PERCENT = 62;
const MIN_IDE_WIDTH_PERCENT = 28;
const MAX_IDE_WIDTH_PERCENT = 80;

export interface CachedIdeWorkspace {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly folderPath: string;
  readonly lastUsedAt: number;
}

export interface IdeWorkspaceRetentionPolicy {
  readonly minCachedWorkspaces: number;
  readonly keepAliveHours: number;
}

export function ideWorkspaceKey(environmentId: EnvironmentId, folderPath: string): string {
  return `${environmentId}::${folderPath}`;
}

export function clampIdeWidthPercent(percent: number): number {
  if (!Number.isFinite(percent)) return DEFAULT_IDE_WIDTH_PERCENT;
  return Math.min(MAX_IDE_WIDTH_PERCENT, Math.max(MIN_IDE_WIDTH_PERCENT, Math.round(percent)));
}

function clampRetentionPolicy(
  policy?: Partial<IdeWorkspaceRetentionPolicy>,
): IdeWorkspaceRetentionPolicy {
  const rawMin = policy?.minCachedWorkspaces ?? DEFAULT_EMBEDDED_IDE_MIN_CACHED_WORKSPACES;
  const rawHours = policy?.keepAliveHours ?? DEFAULT_EMBEDDED_IDE_KEEP_ALIVE_HOURS;
  const minCachedWorkspaces = Number.isFinite(rawMin)
    ? Math.min(
        MAX_EMBEDDED_IDE_CACHED_WORKSPACES,
        Math.max(MIN_EMBEDDED_IDE_CACHED_WORKSPACES, Math.round(rawMin)),
      )
    : DEFAULT_EMBEDDED_IDE_MIN_CACHED_WORKSPACES;
  const keepAliveHours = Number.isFinite(rawHours)
    ? Math.min(
        MAX_EMBEDDED_IDE_KEEP_ALIVE_HOURS,
        Math.max(MIN_EMBEDDED_IDE_KEEP_ALIVE_HOURS, Math.round(rawHours)),
      )
    : DEFAULT_EMBEDDED_IDE_KEEP_ALIVE_HOURS;
  return { minCachedWorkspaces, keepAliveHours };
}

function currentRetentionPolicy(): IdeWorkspaceRetentionPolicy {
  try {
    const settings = getClientSettings();
    return clampRetentionPolicy({
      minCachedWorkspaces: settings.embeddedIdeMinCachedWorkspaces,
      keepAliveHours: settings.embeddedIdeKeepAliveHours,
    });
  } catch {
    return clampRetentionPolicy();
  }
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
  openWorkspace: (
    environmentId: EnvironmentId,
    folderPath: string,
    options?: { readonly policy?: Partial<IdeWorkspaceRetentionPolicy>; readonly now?: number },
  ) => void;
  toggleWorkspace: (
    environmentId: EnvironmentId,
    folderPath: string,
    options?: { readonly policy?: Partial<IdeWorkspaceRetentionPolicy>; readonly now?: number },
  ) => void;
  syncActiveWorkspace: (
    environmentId: EnvironmentId,
    folderPath: string,
    options?: { readonly policy?: Partial<IdeWorkspaceRetentionPolicy>; readonly now?: number },
  ) => void;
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

/**
 * Keeps every workspace accessed within `keepAliveHours` AND at least the `minCachedWorkspaces`
 * most recent workspaces alive so active terminals and editor state are never evicted while in use.
 */
export function upsertRetainedWorkspace(
  workspaces: ReadonlyArray<CachedIdeWorkspace>,
  environmentId: EnvironmentId,
  folderPath: string,
  policy: IdeWorkspaceRetentionPolicy,
  now: number,
): { readonly key: string; readonly next: ReadonlyArray<CachedIdeWorkspace> } {
  const key = ideWorkspaceKey(environmentId, folderPath);
  const existing = workspaces.find((entry) => entry.key === key);
  const next: CachedIdeWorkspace[] = existing
    ? workspaces.map((entry) => (entry.key === key ? { ...entry, lastUsedAt: now } : entry))
    : [...workspaces, { key, environmentId, folderPath, lastUsedAt: now }];

  const keepAliveMs = policy.keepAliveHours * HOUR_MS;

  // Evict least-recently-used stale workspaces while preserving stable array order for mounted views.
  while (next.length > policy.minCachedWorkspaces) {
    let oldestIndex = -1;
    let oldestLastUsedAt = Number.POSITIVE_INFINITY;
    for (let i = 0; i < next.length; i += 1) {
      const entry = next[i];
      if (!entry || entry.key === key) continue;
      if (entry.lastUsedAt < oldestLastUsedAt) {
        oldestLastUsedAt = entry.lastUsedAt;
        oldestIndex = i;
      }
    }
    if (oldestIndex === -1) break;
    const ageMs = now - oldestLastUsedAt;
    if (keepAliveMs > 0 && ageMs <= keepAliveMs) {
      break;
    }
    next.splice(oldestIndex, 1);
  }

  return { key, next };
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
      openWorkspace: (environmentId, folderPath, options) => {
        const trimmed = folderPath.trim();
        if (trimmed.length === 0) return;
        const policy = options?.policy
          ? clampRetentionPolicy(options.policy)
          : currentRetentionPolicy();
        const now = options?.now ?? Date.now();
        const { key, next } = upsertRetainedWorkspace(
          get().workspaces,
          environmentId,
          trimmed,
          policy,
          now,
        );
        set({ isOpen: true, activeKey: key, workspaces: next });
      },
      toggleWorkspace: (environmentId, folderPath, options) => {
        const trimmed = folderPath.trim();
        if (trimmed.length === 0) return;
        const state = get();
        const key = ideWorkspaceKey(environmentId, trimmed);
        if (state.isOpen && state.activeKey === key) {
          set({ isOpen: false });
          return;
        }
        const policy = options?.policy
          ? clampRetentionPolicy(options.policy)
          : currentRetentionPolicy();
        const now = options?.now ?? Date.now();
        const { next } = upsertRetainedWorkspace(
          state.workspaces,
          environmentId,
          trimmed,
          policy,
          now,
        );
        set({ isOpen: true, activeKey: key, workspaces: next });
      },
      syncActiveWorkspace: (environmentId, folderPath, options) => {
        const trimmed = folderPath.trim();
        if (trimmed.length === 0) return;
        const state = get();
        if (!state.isOpen) return;
        const key = ideWorkspaceKey(environmentId, trimmed);
        if (state.activeKey === key) return;
        const policy = options?.policy
          ? clampRetentionPolicy(options.policy)
          : currentRetentionPolicy();
        const now = options?.now ?? Date.now();
        const { next } = upsertRetainedWorkspace(
          state.workspaces,
          environmentId,
          trimmed,
          policy,
          now,
        );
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
