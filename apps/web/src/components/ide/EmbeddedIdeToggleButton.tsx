import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { Code2Icon } from "lucide-react";
import { memo, useEffect } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle } from "../ui/toggle";
import { ideWorkspaceKey, useEmbeddedIdeStore } from "./embeddedIdeStore";

export const EmbeddedIdeToggleButton = memo(function EmbeddedIdeToggleButton({
  environmentId,
  workspacePath,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspacePath: string | null;
}) {
  const gt = useGT();
  const enabled = useClientSettings((settings) => settings.embeddedIdeEnabled);
  const isOpen = useEmbeddedIdeStore((state) => state.isOpen);
  const activeKey = useEmbeddedIdeStore((state) => state.activeKey);
  const toggleWorkspace = useEmbeddedIdeStore((state) => state.toggleWorkspace);
  const syncActiveWorkspace = useEmbeddedIdeStore((state) => state.syncActiveWorkspace);

  // When navigating between threads while the embedded IDE is open, keep it synced to the active
  // workspace using the keep-alive cache so returning to an earlier project never reloads.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the mounted keep-alive IDE pane synced to the active thread's workspace while open
  useEffect(() => {
    if (!enabled || !isOpen || !workspacePath) return;
    syncActiveWorkspace(environmentId, workspacePath);
  }, [enabled, environmentId, isOpen, syncActiveWorkspace, workspacePath]);

  if (!enabled || !workspacePath) return null;

  const isCurrentOpen = isOpen && activeKey === ideWorkspaceKey(environmentId, workspacePath);
  const label = isCurrentOpen ? gt`Hide embedded VS Code` : gt`Open VS Code`;

  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          className="relative shrink-0 [-webkit-app-region:no-drag]"
          pressed={isCurrentOpen}
          onPressedChange={() => toggleWorkspace(environmentId, workspacePath)}
          aria-label={label}
          variant="ghost"
          size="sm"
        >
          <Code2Icon className="size-4" />
        </Toggle>
      }
      label={label}
      side="bottom"
    />
  );
});
