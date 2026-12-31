import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { openFileInEmbeddedIde } from "./embeddedIdeAccess";
import { useEmbeddedIdeStore } from "./embeddedIdeStore";
import type { ExtractedIdeContext } from "./ideContextPrompt";

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/gu, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function relativeDisplayPath(filePath: string, workspacePath?: string): string {
  if (!workspacePath) return filePath;
  const normFile = filePath.replace(/\\/gu, "/");
  const normWs = workspacePath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  if (normFile.startsWith(`${normWs}/`)) {
    return normFile.slice(normWs.length + 1);
  }
  return filePath;
}

function snippetPreview(text: string | null): string | null {
  if (!text) return null;
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      return trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed;
    }
  }
  return null;
}

/**
 * Opens Embedded VS Code (if not already open on `workspacePath`) and reveals the exact file and
 * line range via the IDE bridge, retrying briefly while a freshly opened VS Code window connects.
 */
export async function revealFileInEmbeddedIde(input: {
  readonly environmentId: EnvironmentId;
  readonly filePath: string;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly workspacePath?: string | undefined;
}): Promise<boolean> {
  const store = useEmbeddedIdeStore.getState();
  const activeEntry =
    store.isOpen && store.activeKey !== null
      ? store.workspaces.find(
          (entry) => entry.key === store.activeKey && entry.environmentId === input.environmentId,
        )
      : undefined;
  const normalizedFile = input.filePath.replace(/\\/gu, "/");
  const activeContainsFile =
    activeEntry !== undefined &&
    normalizedFile.startsWith(
      `${activeEntry.folderPath.replace(/\\/gu, "/").replace(/\/+$/u, "")}/`,
    );
  const targetWorkspace =
    (activeContainsFile ? activeEntry.folderPath : undefined) ||
    input.workspacePath ||
    activeEntry?.folderPath ||
    store.workspaces.find((entry) => entry.environmentId === input.environmentId)?.folderPath;

  const alreadyOpen =
    activeEntry !== undefined && (!targetWorkspace || activeEntry.folderPath === targetWorkspace);

  if (!alreadyOpen && targetWorkspace) {
    store.openWorkspace(input.environmentId, targetWorkspace);
  }

  const maxAttempts = alreadyOpen ? 2 : 20;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const result = await openFileInEmbeddedIde({
      environmentId: input.environmentId,
      path: input.filePath,
      line: input.startLine,
      endLine: input.endLine,
      workspacePath: targetWorkspace,
      preserveFocus: false,
    });
    if (result === "ok") return true;
    if (result === "failed") return false;
    await new Promise((resolve) => window.setTimeout(resolve, 450));
  }
  return false;
}

/**
 * Compact Copilot-Chat-style file/range pill rendered above a sent user message instead of the raw
 * `<ide_opened_file>` / `<ide_selection>` XML & code blob. Clicking reveals the location in VS Code.
 */
export function UserMessageIdeContextChip({
  ideContext,
  environmentId,
  workspacePath,
  resolvedTheme,
}: {
  readonly ideContext: ExtractedIdeContext;
  readonly environmentId: EnvironmentId;
  readonly workspacePath?: string | undefined;
  readonly resolvedTheme: "light" | "dark";
}) {
  const gt = useGT();
  const ideEnabled = useClientSettings((settings) => settings.embeddedIdeEnabled);
  const displayPath = relativeDisplayPath(ideContext.filePath, workspacePath);
  const fileName = basenameOf(displayPath);
  const lineRange =
    ideContext.startLine !== null
      ? ideContext.endLine !== null && ideContext.endLine !== ideContext.startLine
        ? `:${ideContext.startLine}-${ideContext.endLine}`
        : `:${ideContext.startLine}`
      : null;
  const preview = snippetPreview(ideContext.selectedText);
  const actionLabel = gt`Open in ${{ editor: "VS Code" }}`;
  const tooltipLabel = (
    <span className="flex max-w-80 flex-col gap-0.5 text-left" dir="ltr">
      <span className="font-mono text-2xs font-medium break-all">
        {displayPath}
        {lineRange ?? ""}
      </span>
      {preview ? (
        <span className="truncate font-mono text-3xs text-muted-foreground">{preview}</span>
      ) : null}
      {ideEnabled ? <span className="text-3xs text-muted-foreground">{actionLabel}</span> : null}
    </span>
  );

  const handleClick = () => {
    if (!ideEnabled) return;
    void revealFileInEmbeddedIde({
      environmentId,
      filePath: ideContext.filePath,
      startLine: ideContext.startLine,
      endLine: ideContext.endLine,
      workspacePath,
    });
  };

  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-1" dir="ltr">
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            disabled={!ideEnabled}
            onClick={handleClick}
            aria-label={`${fileName}${lineRange ?? ""}: ${actionLabel}`}
            className={cn(
              "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-border/70 bg-background/55 px-2 py-0.5 text-2xs text-foreground/90 transition-colors",
              ideEnabled
                ? "cursor-pointer hover:border-primary/40 hover:bg-background/85 hover:text-foreground"
                : "cursor-default opacity-80",
            )}
          >
            <PierreEntryIcon pathValue={fileName} kind="file" theme={resolvedTheme} />
            <span className="truncate font-mono font-medium">{fileName}</span>
            {lineRange ? (
              <span className="shrink-0 font-mono text-3xs text-muted-foreground">{lineRange}</span>
            ) : null}
          </button>
        }
        label={tooltipLabel}
        side="top"
      />
    </div>
  );
}
