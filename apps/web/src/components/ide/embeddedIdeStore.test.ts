import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { clampIdeWidthPercent, ideWorkspaceKey, useEmbeddedIdeStore } from "./embeddedIdeStore";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const DAY_MS = 24 * 3_600_000;

describe("embeddedIdeStore", () => {
  beforeEach(() => {
    useEmbeddedIdeStore.setState({
      isOpen: false,
      ideWidthPercent: 62,
      activeKey: null,
      workspaces: [],
    });
  });

  it("clamps width percentages within safe bounds", () => {
    expect(clampIdeWidthPercent(10)).toBe(28);
    expect(clampIdeWidthPercent(95)).toBe(80);
    expect(clampIdeWidthPercent(55.4)).toBe(55);
  });

  it("keeps all workspaces accessed within 2 days alive even past the minimum count, and evicts stale ones once past 2 days", () => {
    const store = useEmbeddedIdeStore.getState();
    const t0 = 1_700_000_000_000;

    // Open 7 workspaces within the 2-day window: none should be evicted so terminals stay alive.
    for (let i = 1; i <= 7; i += 1) {
      store.openWorkspace(ENV_A, `/workspace/project-${i}`, {
        policy: { minCachedWorkspaces: 5, keepAliveDays: 2 },
        now: t0 + i * 1_000,
      });
    }
    expect(useEmbeddedIdeStore.getState().workspaces).toHaveLength(7);

    // After 2 days + 1 hour, opening a new workspace evicts only stale workspaces down to the minimum of 5.
    const tAfter2Days = t0 + 2 * DAY_MS + 3_600_000;
    store.openWorkspace(ENV_A, "/workspace/project-8", {
      policy: { minCachedWorkspaces: 5, keepAliveDays: 2 },
      now: tAfter2Days,
    });
    const state = useEmbeddedIdeStore.getState();
    expect(state.workspaces).toHaveLength(5);
    expect(state.activeKey).toBe(ideWorkspaceKey(ENV_A, "/workspace/project-8"));
    expect(state.workspaces.map((entry) => entry.folderPath)).toEqual([
      "/workspace/project-4",
      "/workspace/project-5",
      "/workspace/project-6",
      "/workspace/project-7",
      "/workspace/project-8",
    ]);

    // Toggling the active workspace hides the pane while keeping cached workspaces alive.
    store.toggleWorkspace(ENV_A, "/workspace/project-8", { now: tAfter2Days + 1_000 });
    expect(useEmbeddedIdeStore.getState().isOpen).toBe(false);
    expect(useEmbeddedIdeStore.getState().workspaces).toHaveLength(5);
  });

  it("evicts strictly by count when keepAliveDays is 0", () => {
    const store = useEmbeddedIdeStore.getState();
    const t0 = 1_700_000_000_000;
    for (let i = 1; i <= 6; i += 1) {
      store.openWorkspace(ENV_A, `/workspace/project-${i}`, {
        policy: { minCachedWorkspaces: 3, keepAliveDays: 0 },
        now: t0 + i * 1_000,
      });
    }
    expect(useEmbeddedIdeStore.getState().workspaces.map((entry) => entry.folderPath)).toEqual([
      "/workspace/project-4",
      "/workspace/project-5",
      "/workspace/project-6",
    ]);
  });

  it("syncs active workspace across environments only while open", () => {
    const store = useEmbeddedIdeStore.getState();
    store.syncActiveWorkspace(ENV_B, "/remote/repo");
    expect(useEmbeddedIdeStore.getState().isOpen).toBe(false);
    expect(useEmbeddedIdeStore.getState().workspaces).toHaveLength(0);

    store.openWorkspace(ENV_A, "/local/repo");
    store.syncActiveWorkspace(ENV_B, "/remote/repo");
    expect(useEmbeddedIdeStore.getState().activeKey).toBe(ideWorkspaceKey(ENV_B, "/remote/repo"));
    expect(useEmbeddedIdeStore.getState().workspaces).toHaveLength(2);
  });
});
