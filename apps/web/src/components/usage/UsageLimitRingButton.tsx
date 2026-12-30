import { useAtomValue } from "@effect/atom-react";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import { usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { useGT, useMessages } from "gt-react";
import { ChartNoAxesColumnIcon } from "lucide-react";
import { memo, useId } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { useActiveUsageTargetStore } from "./activeUsageTargetStore";
import { resolveSidebarUsageIndicator, type UsageIndicatorTone } from "./usageLimitIndicator.logic";
import { readUsagePagePreferences, saveUsagePagePreferences } from "./usagePagePreferences";

const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];
// Vertical ink span of the 3 Lucide ChartNoAxesColumn bars (y=3..21 with 2px round caps -> y=2..22).
const ICON_FILL_BOTTOM_Y = 22;
const ICON_FILL_SPAN = 20;

function indicatorFillClass(tone: UsageIndicatorTone): string {
  switch (tone) {
    case "error":
      return "text-destructive";
    case "warning":
      return "text-warning";
    case "normal":
      return "text-primary";
    case "muted":
      return "text-muted-foreground";
  }
}

/**
 * The original 3-bar Usage icon filled smoothly from bottom (0% used / free) to top
 * (100% used / exhausted) so usage status is visible at a glance without adding clutter
 * or duplicating circular icons in the sidebar footer.
 */
function UsageMeterBarsIcon({
  usedPercent,
  tone,
}: {
  readonly usedPercent: number | null;
  readonly tone: UsageIndicatorTone;
}) {
  const clipId = useId();
  const clamped = usedPercent === null ? 0 : Math.min(100, Math.max(0, usedPercent));
  const fillHeight = clamped > 0 ? Math.max(2.5, (clamped / 100) * ICON_FILL_SPAN) : 0;
  const fillY = ICON_FILL_BOTTOM_Y - fillHeight;

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4 shrink-0"
    >
      <defs>
        <clipPath id={clipId}>
          <rect x="0" y={fillY} width="24" height={fillHeight} />
        </clipPath>
      </defs>
      {/* Base silhouette (unfilled / available capacity) */}
      <g className={usedPercent === null ? "text-muted-foreground/70" : "text-muted-foreground/35"}>
        <path d="M5 21v-6" />
        <path d="M12 21V9" />
        <path d="M19 21V3" />
      </g>
      {/* Active fill rising from bottom to top as usage is consumed */}
      {fillHeight > 0 ? (
        <g
          clipPath={`url(#${clipId})`}
          className={cn("transition-colors", indicatorFillClass(tone))}
        >
          <path d="M5 21v-6" />
          <path d="M12 21V9" />
          <path d="M19 21V3" />
        </g>
      ) : null}
    </svg>
  );
}

/**
 * Replaces the sidebar's Usage icon with a live bottom-to-top filled meter based on the original
 * 3-bar Usage icon (tracking the active thread's provider weekly limit) when
 * `usageLimitsAlwaysVisible` is enabled. Clicking opens the Usage Limits page directly.
 */
export const UsageLimitRingButton = memo(function UsageLimitRingButton({
  onOpenUsage,
}: {
  readonly onOpenUsage: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const alwaysVisible = useClientSettings((settings) => settings.usageLimitsAlwaysVisible);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const target = useActiveUsageTargetStore((state) => state.target);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const envId = target?.environmentId ?? primaryEnvironmentId;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(envId));
  const rawProviders = serverConfig?.providers ?? EMPTY_SERVER_PROVIDERS;
  const nowMinute = useNowMinute();

  const openUsageLimits = () => {
    if (alwaysVisible) {
      saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
    }
    onOpenUsage();
  };

  if (!alwaysVisible) {
    return (
      <SidebarMenuItem className="min-w-0 *:max-w-full">
        <SharedTooltipTrigger
          render={
            <SidebarMenuButton aria-label={gt`Usage`} onClick={openUsageLimits} size="icon">
              <ChartNoAxesColumnIcon />
            </SidebarMenuButton>
          }
          label={gt`Usage`}
        />
      </SidebarMenuItem>
    );
  }

  const providers = resolveProvidersForCwd(rawProviders, target?.cwd ?? null);
  const sources = serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES;
  const now = Date.parse(`${nowMinute}:00Z`);
  const indicator = resolveSidebarUsageIndicator({
    target,
    providers,
    sources,
    now,
    fallbackDriverLabel: (driver) => providerClients.get(driver)?.label ?? driver,
  });

  const displayPercent = indicator
    ? Math.round(usageLimitDisplayPercent(indicator.remainingPercent, showUsed))
    : null;
  const resetAtMs = indicator?.resetsAt ? Date.parse(indicator.resetsAt) : Number.NaN;
  const resetTime =
    indicator?.resetsAt && Number.isFinite(resetAtMs) && resetAtMs > now
      ? formatUpcomingTimestamp(indicator.resetsAt, timestampFormat, now, undefined, m)
      : null;

  const titlePrefix = indicator
    ? indicator.providerLabel &&
      !indicator.windowLabel.toLowerCase().includes(indicator.providerLabel.toLowerCase())
      ? `${indicator.providerLabel} · ${indicator.windowLabel}`
      : indicator.windowLabel
    : null;

  const headline =
    indicator && titlePrefix && displayPercent !== null
      ? showUsed
        ? gt`${{ label: titlePrefix }}: ${{ percent: `${displayPercent}%` }} used`
        : gt`${{ label: titlePrefix }}: ${{ percent: `${displayPercent}%` }} left`
      : gt`Usage limits`;

  const subtitle = resetTime
    ? gt`Resets ${{ time: resetTime }}`
    : indicator === null
      ? gt`Open usage limits`
      : null;

  const ariaLabel = subtitle ? `${headline}. ${subtitle}` : headline;

  return (
    <SidebarMenuItem className="min-w-0 *:max-w-full" data-usage-limit-ring>
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={ariaLabel} onClick={openUsageLimits} size="icon">
            <UsageMeterBarsIcon
              usedPercent={indicator?.usedPercent ?? null}
              tone={indicator?.tone ?? "muted"}
            />
          </SidebarMenuButton>
        }
        label={
          <div className="flex flex-col gap-0.5 py-0.5">
            <span className="font-medium text-foreground tabular-nums">{headline}</span>
            {subtitle ? <span className="text-muted-foreground">{subtitle}</span> : null}
          </div>
        }
        side="top"
        align="start"
      />
    </SidebarMenuItem>
  );
});
