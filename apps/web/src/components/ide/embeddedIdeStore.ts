import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_EMBEDDED_IDE_KEEP_ALIVE_DAYS,
  DEFAULT_EMBEDDED_IDE_MIN_CACHED_WORKSPACES,
  MAX_EMBEDDED_IDE_CACHED_WORKSPACES,
  MAX_EMBEDDED_IDE_KEEP_ALIVE_DAYS,
  MIN_EMBEDDED_IDE_CACHED_WORKSPACES,
  MIN_EMBEDDED_IDE_KEEP_ALIVE_DAYS,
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

const DAY_MS = 24 * 3_600_000;
const DEFAULT_IDE_WIDTH_PERCENT = 62;
const MIN_IDE_WIDTH_PERCENT = 28;
const MAX_IDE_WIDTH_PERCENT = 80;
const MAX_PERSISTED_OPEN_THREADS = 200;

export interface CachedIdeWorkspace {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly folderPath: string;
  readonly lastUsedAt: number;
}

export interface IdeWorkspaceRetentionPolicy {
  readonly minCachedWorkspaces: number;
  readonly keepAliveDays: number;
}

export function ideWorkspaceKey(environmentId: EnvironmentId, folderPath: string): string {
  return `${environmentId}::${folderPath}`;
}

export function ideThreadKey(environmentId: EnvironmentId, threadId: string): string {
  return `${environmentId}::${threadId}`;
}

export function clampIdeWidthPercent(percent: number): number {
  if (!Number.isFinite(percent)) return DEFAULT_IDE_WIDTH_PERCENT;
  return Math.min(MAX_IDE_WIDTH_PERCENT, Math.max(MIN_IDE_WIDTH_PERCENT, Math.round(percent)));
}

function clampRetentionPolicy(
  policy?: Partial<IdeWorkspaceRetentionPolicy>,
): IdeWorkspaceRetentionPolicy {
  const rawMin = policy?.minCachedWorkspaces ?? DEFAULT_EMBEDDED_IDE_MIN_CACHED_WORKSPACES;
  const rawDays = policy?.keepAliveDays ?? DEFAULT_EMBEDDED_IDE_KEEP_ALIVE_DAYS;
  const minCachedWorkspaces = Number.isFinite(rawMin)
    ? Math.min(
        MAX_EMBEDDED_IDE_CACHED_WORKSPACES,
        Math.max(MIN_EMBEDDED_IDE_CACHED_WORKSPACES, Math.round(rawMin)),
      )
    : DEFAULT_EMBEDDED_IDE_MIN_CACHED_WORKSPACES;
  const keepAliveDays = Number.isFinite(rawDays)
    ? Math.min(
        MAX_EMBEDDED_IDE_KEEP_ALIVE_DAYS,
        Math.max(MIN_EMBEDDED_IDE_KEEP_ALIVE_DAYS, Math.round(rawDays)),
      )
    : DEFAULT_EMBEDDED_IDE_KEEP_ALIVE_DAYS;
  return { minCachedWorkspaces, keepAliveDays };
}

function currentRetentionPolicy(): IdeWorkspaceRetentionPolicy {
  try {
    const settings = getClientSettings();
    return clampRetentionPolicy({
      minCachedWorkspaces: settings.embeddedIdeMinCachedWorkspaces,
      keepAliveDays: settings.embeddedIdeKeepAliveDays,
    });
  } catch {
    return clampRetentionPolicy();
  }
}

function withOpenThread(
  openThreads: Readonly<Record<string, string>>,
  threadKey: string,
  folderPath: string,
): Readonly<Record<string, string>> {
  const entries = Object.entries(openThreads).filter(([key]) => key !== threadKey);
  entries.push([threadKey, folderPath]);
  const bounded =
    entries.length > MAX_PERSISTED_OPEN_THREADS
      ? entries.slice(entries.length - MAX_PERSISTED_OPEN_THREADS)
      : entries;
  return Object.fromEntries(bounded);
}

function withoutOpenThread(
  openThreads: Readonly<Record<string, string>>,
  threadKey: string | null,
): Readonly<Record<string, string>> {
  if (!threadKey || !(threadKey in openThreads)) return openThreads;
  const next = { ...openThreads };
  delete next[threadKey];
  return next;
}

type WorkspaceMutationOptions = {
  readonly policy?: Partial<IdeWorkspaceRetentionPolicy>;
  readonly now?: number;
};

interface EmbeddedIdeStoreState {
  isOpen: boolean;
  ideWidthPercent: number;
  activeKey: string | null;
  activeThreadKey: string | null;
  /** Maps `threadKey -> folderPath` for threads where Embedded IDE is open (persisted per thread). */
  openThreads: Readonly<Record<string, string>>;
  workspaces: ReadonlyArray<CachedIdeWorkspace>;
  includeIdeContext: boolean;
  bridgeConnected: boolean;
  editorContext: IdeEditorContext | null;
  editorContextEnvironmentId: EnvironmentId | null;
  openWorkspace: (
    environmentId: EnvironmentId,
    folderPath: string,
    options?: WorkspaceMutationOptions,
  ) => void;
  toggleThreadWorkspace: (
    threadKey: string,
    environmentId: EnvironmentId,
    folderPath: string,
    options?: WorkspaceMutationOptions,
  ) => void;
  activateThread: (
    threadKey: string,
    environmentId: EnvironmentId,
    folderPath: string | null,
    options?: WorkspaceMutationOptions,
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
 * Keeps every workspace accessed within `keepAliveDays` AND at least the `minCachedWorkspaces`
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

  const keepAliveMs = policy.keepAliveDays * DAY_MS;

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
      activeThreadKey: null,
      openThreads: {},
      workspaces: [],
      includeIdeContext: true,
      bridgeConnected: false,
      editorContext: null,
      editorContextEnvironmentId: null,
      openWorkspace: (environmentId, folderPath, options) => {
        const trimmed = folderPath.trim();
        if (trimmed.length === 0) return;
        const state = get();
        const policy = options?.policy
          ? clampRetentionPolicy(options.policy)
          : currentRetentionPolicy();
        const now = options?.now ?? Date.now();
        const { key, next } = upsertRetainedWorkspace(
          state.workspaces,
          environmentId,
          trimmed,
          policy,
          now,
        );
        const openThreads = state.activeThreadKey
          ? withOpenThread(state.openThreads, state.activeThreadKey, trimmed)
          : state.openThreads;
        set({ isOpen: true, activeKey: key, workspaces: next, openThreads });
      },
      toggleThreadWorkspace: (threadKey, environmentId, folderPath, options) => {
        const trimmed = folderPath.trim();
        if (trimmed.length === 0) return;
        const state = get();
        if (state.isOpen && state.activeThreadKey === threadKey) {
          set({
            isOpen: false,
            openThreads: withoutOpenThread(state.openThreads, threadKey),
          });
          return;
        }
        const targetFolder = state.openThreads[threadKey]?.trim() || trimmed;
        const policy = options?.policy
          ? clampRetentionPolicy(options.policy)
          : currentRetentionPolicy();
        const now = options?.now ?? Date.now();
        const { key, next } = upsertRetainedWorkspace(
          state.workspaces,
          environmentId,
          targetFolder,
          policy,
          now,
        );
        set({
          isOpen: true,
          activeThreadKey: threadKey,
          activeKey: key,
          workspaces: next,
          openThreads: withOpenThread(state.openThreads, threadKey, targetFolder),
        });
      },
      activateThread: (threadKey, environmentId, folderPath, options) => {
        const state = get();
        const savedFolder = state.openThreads[threadKey]?.trim();
        const targetFolder = savedFolder || folderPath?.trim() || "";
        if (!savedFolder || targetFolder.length === 0) {
          if (state.activeThreadKey !== threadKey || state.isOpen) {
            set({ activeThreadKey: threadKey, isOpen: false });
          }
          return;
        }
        const expectedKey = ideWorkspaceKey(environmentId, targetFolder);
        if (
          state.activeThreadKey === threadKey &&
          state.isOpen &&
          state.activeKey === expectedKey
        ) {
          return;
        }
        const policy = options?.policy
          ? clampRetentionPolicy(options.policy)
          : currentRetentionPolicy();
        const now = options?.now ?? Date.now();
        const { key, next } = upsertRetainedWorkspace(
          state.workspaces,
          environmentId,
          targetFolder,
          policy,
          now,
        );
        set({
          activeThreadKey: threadKey,
          activeKey: key,
          isOpen: true,
          workspaces: next,
        });
      },
      close: () => {
        const state = get();
        set({
          isOpen: false,
          openThreads: withoutOpenThread(state.openThreads, state.activeThreadKey),
        });
      },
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
        openThreads: state.openThreads,
      }),
    },
  ),
);
