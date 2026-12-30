import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type LimitPace,
  type LimitPoolWindow,
  limitsNotice,
  paceOf,
  planUsageWindows,
  remainingPercent,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";

import { nextPoolReset, resolveThreadDetailsLimits } from "../chat/ThreadDetailsUsage.logic";
import type { ActiveUsageTarget } from "./activeUsageTargetStore";

export type UsageIndicatorTone = "muted" | "normal" | "warning" | "error";

export interface ResolvedUsageIndicator {
  readonly driver: ServerProvider["driver"] | null;
  readonly providerLabel: string | null;
  readonly windowLabel: string;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetsAt: string | null;
  readonly pace: LimitPace | null;
  readonly tone: UsageIndicatorTone;
}

type AnyUsageWindow = ServerProviderUsageWindow | LimitPoolWindow;

function isPoolWindow(window: AnyUsageWindow): window is LimitPoolWindow {
  return "members" in window;
}

function selectPreferredWindow(
  driver: ServerProvider["driver"] | undefined,
  model: string | null,
  windows: ReadonlyArray<AnyUsageWindow>,
): AnyUsageWindow | null {
  if (windows.length === 0) return null;

  const weekly = windows.filter((window) => window.kind === "weekly");
  if (weekly.length > 0) {
    if (driver === "claudeAgent") {
      // Prefer the general all-models weekly window ("seven_day") when available.
      const general = weekly.find((window) => window.id === "seven_day");
      if (general) return general;
      const matchingModel = weekly.find((window) => windowLimitsModel(window, model));
      if (matchingModel) return matchingModel;
    }
    if (driver === "antigravity" && model) {
      const isGemini = model.toLowerCase().includes("gemini");
      const familyMatch = weekly.find((window) => {
        const prefix = window.id.match(/^(gemini|3p)-/)?.[1];
        return prefix !== undefined && (prefix === "gemini") === isGemini;
      });
      if (familyMatch) return familyMatch;
    }
    return weekly[0] ?? null;
  }

  // No weekly window exists for this provider: pick the most constrained active window.
  let worst: AnyUsageWindow | null = null;
  let worstLeft = 101;
  for (const window of windows) {
    const left = isPoolWindow(window) ? window.remainingPercent : remainingPercent(window);
    if (worst === null || left < worstLeft) {
      worst = window;
      worstLeft = left;
    }
  }
  return worst;
}

export function resolveUsageIndicatorTone(
  usedPercent: number,
  pace: LimitPace | null,
): UsageIndicatorTone {
  if (usedPercent <= 0) return "muted";
  if (usedPercent >= 90) return "error";
  if (usedPercent >= 75 || pace === "ahead") return "warning";
  return "normal";
}

/**
 * Computes sequential left-to-right fill ratios (`0..1`) for the 3 ascending usage meter bars
 * (shortest bar: 0–33.3%, middle bar: 33.3–66.7%, tallest bar: 66.7–100%).
 */
export function resolveUsageMeterBarFills(
  usedPercent: number | null,
): readonly [number, number, number] {
  if (usedPercent === null || !Number.isFinite(usedPercent) || usedPercent <= 0) {
    return [0, 0, 0];
  }
  const scaled = (Math.min(100, Math.max(0, usedPercent)) / 100) * 3;
  return [
    Math.min(1, Math.max(0, scaled)),
    Math.min(1, Math.max(0, scaled - 1)),
    Math.min(1, Math.max(0, scaled - 2)),
  ];
}

export function resolveSidebarUsageIndicator(input: {
  readonly target: ActiveUsageTarget | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
  readonly fallbackDriverLabel: (driver: ServerProvider["driver"]) => string;
}): ResolvedUsageIndicator | null {
  const { target, providers, sources, now, fallbackDriverLabel } = input;
  const currentProvider = target
    ? providers.find((entry) => entry.instanceId === target.providerInstanceId)
    : undefined;
  const resolved = target
    ? resolveThreadDetailsLimits(target.providerInstanceId, target.model, providers, sources, now)
    : null;

  let activeDriver: ServerProvider["driver"] | undefined = currentProvider?.driver;
  let providerLabel: string | null = currentProvider
    ? currentProvider.displayName?.trim() || fallbackDriverLabel(currentProvider.driver)
    : null;
  let activeModel: string | null = target?.model ?? null;
  if (activeModel && currentProvider) {
    activeModel =
      currentProvider.models.find((m) => m.aliases?.includes(activeModel!))?.slug ?? activeModel;
  }
  let windows: ReadonlyArray<AnyUsageWindow> =
    resolved?.kind === "pool"
      ? resolved.windows
      : resolved?.kind === "instance" && limitsNotice(resolved.limits) === null
        ? planUsageWindows(currentProvider?.driver, resolved.limits.windows)
        : [];

  if (windows.length === 0 && target?.providerInstanceId == null) {
    for (const provider of providers) {
      if (!provider.enabled || !provider.installed || provider.status === "error") continue;
      if (provider.usageLimits && limitsNotice(provider.usageLimits) !== null) continue;
      const candidate = planUsageWindows(provider.driver, provider.usageLimits?.windows ?? []);
      if (candidate.length > 0) {
        activeDriver = provider.driver;
        providerLabel = provider.displayName?.trim() || fallbackDriverLabel(provider.driver);
        activeModel = null;
        windows = candidate;
        break;
      }
    }
  }

  const chosen = selectPreferredWindow(activeDriver, activeModel, windows);
  if (!chosen) return null;

  const rawLeft = isPoolWindow(chosen) ? chosen.remainingPercent : remainingPercent(chosen);
  const clampedLeft = Math.round(Math.min(100, Math.max(0, rawLeft)));
  const usedPercent = 100 - clampedLeft;
  const pace = isPoolWindow(chosen) ? chosen.pace : paceOf(chosen, now);
  const resetsAt = isPoolWindow(chosen)
    ? (nextPoolReset(chosen, now)?.member.window.resetsAt ?? null)
    : (chosen.resetsAt ?? null);

  return {
    driver: activeDriver ?? null,
    providerLabel,
    windowLabel: chosen.label,
    usedPercent,
    remainingPercent: clampedLeft,
    resetsAt,
    pace,
    tone: resolveUsageIndicatorTone(usedPercent, pace),
  };
}
