import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveSidebarUsageIndicator,
  resolveUsageIndicatorTone,
  resolveUsageMeterBarFills,
} from "./usageLimitIndicator.logic";

function makeProvider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-30T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  } as ServerProvider;
}

const NOW = Date.parse("2026-12-30T01:00:00.000Z");

describe("resolveSidebarUsageIndicator", () => {
  it("prefers the general weekly window (seven_day) for Claude over 5-hour session", () => {
    const provider = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-30T00:55:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 12,
            resetsAt: "2026-12-30T05:00:00.000Z",
          },
          {
            id: "seven_day_sonnet",
            kind: "weekly",
            label: "Weekly · Sonnet",
            usedPercent: 20,
            resetsAt: "2027-01-03T14:00:00.000Z",
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly · all models",
            usedPercent: 64,
            resetsAt: "2027-01-03T14:00:00.000Z",
          },
        ],
      },
    });

    const result = resolveSidebarUsageIndicator({
      target: {
        environmentId: EnvironmentId.make("local"),
        providerInstanceId: provider.instanceId,
        model: "claude-opus-4-6",
        cwd: null,
      },
      providers: [provider],
      sources: [],
      now: NOW,
      fallbackDriverLabel: (driver) => driver,
    });

    expect(result).toMatchObject({
      providerLabel: "Claude",
      windowLabel: "Weekly · all models",
      usedPercent: 64,
      remainingPercent: 36,
      resetsAt: "2027-01-03T14:00:00.000Z",
      tone: "normal",
    });
  });

  it("ignores Codex empty individual credits and selects weekly plan window", () => {
    const codex = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      usageLimits: {
        checkedAt: "2026-12-30T00:55:00.000Z",
        windows: [
          {
            id: "individual",
            kind: "other",
            label: "Credits",
            usedPercent: 100,
          },
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 15,
            resetsAt: "2026-12-30T04:00:00.000Z",
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 92,
            resetsAt: "2027-01-02T12:00:00.000Z",
          },
        ],
      },
    });

    const result = resolveSidebarUsageIndicator({
      target: {
        environmentId: EnvironmentId.make("local"),
        providerInstanceId: codex.instanceId,
        model: "gpt-5.4",
        cwd: null,
      },
      providers: [codex],
      sources: [],
      now: NOW,
      fallbackDriverLabel: (driver) => driver,
    });

    expect(result).toMatchObject({
      providerLabel: "Codex",
      windowLabel: "Weekly",
      usedPercent: 92,
      remainingPercent: 8,
      tone: "error",
    });
  });

  it("maps used percent and pace to semantic tones", () => {
    expect(resolveUsageIndicatorTone(0, null)).toBe("muted");
    expect(resolveUsageIndicatorTone(45, "under")).toBe("normal");
    expect(resolveUsageIndicatorTone(45, "ahead")).toBe("warning");
    expect(resolveUsageIndicatorTone(78, "on")).toBe("warning");
    expect(resolveUsageIndicatorTone(95, "on")).toBe("error");
  });

  it("fills the 3 usage meter bars sequentially from left (shortest) to right (tallest)", () => {
    expect(resolveUsageMeterBarFills(null)).toEqual([0, 0, 0]);
    expect(resolveUsageMeterBarFills(0)).toEqual([0, 0, 0]);

    const low = resolveUsageMeterBarFills(20);
    expect(low[0]).toBeCloseTo(0.6, 5);
    expect(low[1]).toBe(0);
    expect(low[2]).toBe(0);

    const mid = resolveUsageMeterBarFills(50);
    expect(mid[0]).toBe(1);
    expect(mid[1]).toBeCloseTo(0.5, 5);
    expect(mid[2]).toBe(0);

    const high = resolveUsageMeterBarFills(80);
    expect(high[0]).toBe(1);
    expect(high[1]).toBe(1);
    expect(high[2]).toBeCloseTo(0.4, 5);

    expect(resolveUsageMeterBarFills(100)).toEqual([1, 1, 1]);
  });
});
