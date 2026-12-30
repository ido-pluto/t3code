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
import {
  resolveSidebarUsageIndicator,
  resolveUsageMeterBarFills,
  type UsageIndicatorTone,
} from "./usageLimitIndicator.logic";
import { readUsagePagePreferences, saveUsagePagePreferences } from "./usagePagePreferences";

const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];
const BAR_STROKE_CAP_RADIUS = 1.125;
const METER_BARS = [
  { id: "short", d: "M5 21v-6", x: 0, width: 9, topY: 15, bottomY: 21 },
  { id: "medium", d: "M12 21V9", x: 8.5, width: 7, topY: 9, bottomY: 21 },
  { id: "tall", d: "M19 21V3", x: 15.5, width: 8.5, topY: 3, bottomY: 21 },
] as const;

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
 * The original 3-bar Usage icon filled progressively from left to right (short → medium → tall
 * bar) as weekly capacity is consumed, so usage reads naturally like a signal/level meter without
 * adding clutter or duplicating circular icons in the sidebar footer.
 */
function UsageMeterBarsIcon({
  usedPercent,
  tone,
}: {
  readonly usedPercent: number | null;
  readonly tone: UsageIndicatorTone;
}) {
  const baseClipId = useId();
  const barFills = resolveUsageMeterBarFills(usedPercent);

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
        {METER_BARS.map((bar, index) => {
          const fill = barFills[index] ?? 0;
          if (fill <= 0 || fill >= 0.99) return null;
          const inkBottom = bar.bottomY + BAR_STROKE_CAP_RADIUS;
          const inkHeight = bar.bottomY - bar.topY + BAR_STROKE_CAP_RADIUS * 2;
          const rectHeight = Math.max(2.25, fill * inkHeight);
          return (
            <clipPath key={bar.id} id={`${baseClipId}-${bar.id}`}>
              <rect x={bar.x} y={inkBottom - rectHeight} width={bar.width} height={rectHeight} />
            </clipPath>
          );
        })}
      </defs>
      {/* Base silhouette (unfilled / available capacity) */}
      <g className={usedPercent === null ? "text-muted-foreground/70" : "text-muted-foreground/35"}>
        {METER_BARS.map((bar) => (
          <path key={bar.id} d={bar.d} />
        ))}
      </g>
      {/* Active fill progressing left-to-right from shortest bar to tallest bar */}
      <g className={cn("transition-colors", indicatorFillClass(tone))}>
        {METER_BARS.map((bar, index) => {
          const fill = barFills[index] ?? 0;
          if (fill <= 0) return null;
          return (
            <path
              key={bar.id}
              d={bar.d}
              clipPath={fill < 0.99 ? `url(#${baseClipId}-${bar.id})` : undefined}
            />
          );
        })}
      </g>
    </svg>
  );
}

/**
 * Replaces the sidebar's Usage icon with a live left-to-right progressive meter based on the
 * original 3-bar Usage icon (tracking the active thread's provider weekly limit) when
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
