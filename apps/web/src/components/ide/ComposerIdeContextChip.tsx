import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { FileCode2Icon, PlusIcon, XIcon } from "lucide-react";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useEmbeddedIdeStore } from "./embeddedIdeStore";
import { revealFileInEmbeddedIde } from "./UserMessageIdeContextChip";

function formatSelectionPreview(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      return trimmed.length > 72 ? `${trimmed.slice(0, 72)}…` : trimmed;
    }
  }
  return null;
}

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Live Copilot-Chat-style context chip rendered inside the Chat Composer whenever
 * Embedded VS Code has an active file or highlighted selection on the same environment.
 */
export function ComposerIdeContextChip({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const enabled = useClientSettings((settings) => settings.embeddedIdeEnabled);
  const isOpen = useEmbeddedIdeStore((state) => state.isOpen);
  const includeIdeContext = useEmbeddedIdeStore((state) => state.includeIdeContext);
  const editorContext = useEmbeddedIdeStore((state) => state.editorContext);
  const editorContextEnvironmentId = useEmbeddedIdeStore(
    (state) => state.editorContextEnvironmentId,
  );
  const setIncludeIdeContext = useEmbeddedIdeStore((state) => state.setIncludeIdeContext);

  if (
    !enabled ||
    !isOpen ||
    editorContextEnvironmentId !== environmentId ||
    !editorContext?.activeFile
  ) {
    return null;
  }

  const relativePath = editorContext.relativePath || editorContext.activeFile;
  const fileName = basenameOf(relativePath);
  const selection =
    editorContext.selection && editorContext.selection.text.trim().length > 0
      ? editorContext.selection
      : null;
  const lineRange = selection
    ? selection.startLine === selection.endLine
      ? `L${selection.startLine}`
      : `L${selection.startLine}-${selection.endLine}`
    : null;
  const snippet = selection ? formatSelectionPreview(selection.text) : null;
  const tooltipText = includeIdeContext
    ? gt`Attached to next chat message (click to pause)`
    : gt`IDE context paused (click to attach to chat)`;

  const openLabel = gt`Open in ${{ editor: "VS Code" }}`;
  const activeFilePath = editorContext.activeFile;
  const activeWorkspacePath = editorContext.workspacePath;

  return (
    <div
      data-testid="composer-ide-context-chip"
      className="flex items-center gap-1.5 px-3 pt-2.5 pb-0.5"
    >
      <div
        className={cn(
          "inline-flex max-w-full min-w-0 items-center rounded-md border text-2xs transition-colors",
          includeIdeContext
            ? selection
              ? "border-primary/35 bg-primary/10 text-foreground"
              : "border-border/80 bg-muted/50 text-foreground/90"
            : "border-dashed border-border/60 bg-transparent text-muted-foreground/75",
        )}
      >
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onClick={() => {
                void revealFileInEmbeddedIde({
                  environmentId,
                  filePath: activeFilePath,
                  startLine: selection?.startLine ?? null,
                  endLine: selection?.endLine ?? null,
                  workspacePath: activeWorkspacePath,
                });
              }}
              aria-label={`${fileName}${lineRange ? ` ${lineRange}` : ""}: ${openLabel}`}
              className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-s-md py-0.5 ps-2 pe-1.5 transition-colors hover:bg-background/30"
            >
              <FileCode2Icon
                className={cn(
                  "size-3 shrink-0",
                  includeIdeContext && selection ? "text-primary" : "text-muted-foreground",
                )}
              />
              <span
                className={cn(
                  "shrink-0 font-mono font-medium",
                  !includeIdeContext && "line-through",
                )}
                dir="ltr"
              >
                {fileName}
              </span>
              {lineRange ? (
                <span
                  className={cn(
                    "shrink-0 rounded px-1 py-px font-mono text-3xs",
                    includeIdeContext
                      ? "bg-primary/15 text-primary"
                      : "bg-muted/60 text-muted-foreground",
                  )}
                  dir="ltr"
                >
                  {lineRange}
                </span>
              ) : null}
              {snippet ? (
                <span
                  className="min-w-0 truncate font-mono text-2xs text-muted-foreground/85"
                  dir="ltr"
                >
                  {snippet}
                </span>
              ) : null}
            </button>
          }
          label={`${relativePath}${lineRange ? ` (${lineRange})` : ""}: ${openLabel}`}
          side="top"
        />
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onClick={() => setIncludeIdeContext(!includeIdeContext)}
              aria-label={
                includeIdeContext
                  ? gt`Active IDE context included in chat (click to disable)`
                  : gt`Active IDE context paused (click to include in chat)`
              }
              className="inline-flex shrink-0 cursor-pointer items-center rounded-e-md px-1.5 py-0.5 text-muted-foreground/70 transition-colors hover:bg-background/30 hover:text-foreground"
            >
              {includeIdeContext ? (
                <XIcon className="size-3 shrink-0" />
              ) : (
                <PlusIcon className="size-3 shrink-0" />
              )}
            </button>
          }
          label={tooltipText}
          side="top"
        />
      </div>
    </div>
  );
}
