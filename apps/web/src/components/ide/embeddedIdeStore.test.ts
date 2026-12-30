import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { clampIdeWidthPercent, ideWorkspaceKey, useEmbeddedIdeStore } from "./embeddedIdeStore";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");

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

  it("caches up to 5 workspaces in LRU order and toggles cleanly", () => {
    const store = useEmbeddedIdeStore.getState();
    for (let i = 1; i <= 6; i += 1) {
      store.openWorkspace(ENV_A, `/workspace/project-${i}`);
    }
    const state = useEmbeddedIdeStore.getState();
    expect(state.isOpen).toBe(true);
    expect(state.workspaces).toHaveLength(5);
    expect(state.activeKey).toBe(ideWorkspaceKey(ENV_A, "/workspace/project-6"));

    // Toggling the active workspace closes the pane while keeping cached workspaces alive.
    store.toggleWorkspace(ENV_A, "/workspace/project-6");
    expect(useEmbeddedIdeStore.getState().isOpen).toBe(false);
    expect(useEmbeddedIdeStore.getState().workspaces).toHaveLength(5);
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
