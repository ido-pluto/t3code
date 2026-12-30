import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { memo, useEffect } from "react";
import { create } from "zustand";

export interface ActiveUsageTarget {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly cwd: string | null;
}

interface ActiveUsageTargetStoreState {
  target: ActiveUsageTarget | null;
  owner: symbol | null;
  setTarget: (owner: symbol, target: ActiveUsageTarget | null) => void;
  clearOwner: (owner: symbol) => void;
}

export const useActiveUsageTargetStore = create<ActiveUsageTargetStoreState>()((set) => ({
  target: null,
  owner: null,
  setTarget: (owner, target) => set({ owner, target }),
  clearOwner: (owner) =>
    set((state) => (state.owner === owner ? { owner: null, target: null } : state)),
}));

export const ActiveUsageTargetSync = memo(function ActiveUsageTargetSync({
  environmentId,
  providerInstanceId,
  model,
  cwd,
}: ActiveUsageTarget) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shares the active thread's model/provider with the sidebar's usage limit ring button and clears on unmount
  useEffect(() => {
    const owner = Symbol("ActiveUsageTargetSync");
    useActiveUsageTargetStore.getState().setTarget(owner, {
      environmentId,
      providerInstanceId,
      model,
      cwd,
    });
    return () => {
      useActiveUsageTargetStore.getState().clearOwner(owner);
    };
  }, [cwd, environmentId, model, providerInstanceId]);
  return null;
});
