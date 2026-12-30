import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { Code2Icon } from "lucide-react";
import { memo, useContext, useEffect } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle } from "../ui/toggle";
import { ideThreadKey, useEmbeddedIdeStore } from "./embeddedIdeStore";

export const EmbeddedIdeToggleButton = memo(function EmbeddedIdeToggleButton({
  threadId,
  environmentId,
  workspacePath,
}: {
  readonly threadId: string;
  readonly environmentId: EnvironmentId;
  readonly workspacePath: string | null;
}) {
  const gt = useGT();
  const isBackground = useContext(BackgroundThreadContext);
  const enabled = useClientSettings((settings) => settings.embeddedIdeEnabled);
  const isOpen = useEmbeddedIdeStore((state) => state.isOpen);
  const activeThreadKey = useEmbeddedIdeStore((state) => state.activeThreadKey);
  const toggleThreadWorkspace = useEmbeddedIdeStore((state) => state.toggleThreadWorkspace);
  const activateThread = useEmbeddedIdeStore((state) => state.activateThread);

  const threadKey = ideThreadKey(environmentId, threadId);

  // Sync per-thread open/closed visibility whenever the foreground thread changes, while keeping
  // previously opened workspaces mounted in the retention cache so returning never reloads.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles per-thread IDE visibility when switching foreground threads
  useEffect(() => {
    if (!enabled || isBackground) return;
    activateThread(threadKey, environmentId, workspacePath);
  }, [activateThread, enabled, environmentId, isBackground, threadKey, workspacePath]);

  if (!enabled || !workspacePath) return null;

  const isCurrentOpen = isOpen && activeThreadKey === threadKey;
  const label = isCurrentOpen ? gt`Hide embedded VS Code` : gt`Open VS Code`;

  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          className="relative shrink-0 [-webkit-app-region:no-drag]"
          pressed={isCurrentOpen}
          onPressedChange={() => toggleThreadWorkspace(threadKey, environmentId, workspacePath)}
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
