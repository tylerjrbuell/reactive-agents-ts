import { describe, expect, test } from "bun:test";
import {
  ONBOARDING_STEPS,
  clampOnboardingStep,
  firstRunBaselinePatch,
  normalizeVersion,
  onboardingCompletePatch,
  resolveFirstRunModal,
  whatsNewDismissPatch,
} from "./first-run.js";
import { WHATS_NEW_RELEASES, latestWhatsNew, releaseForVersion, releaseMatchesVersion } from "./whats-new.js";

describe("first-run modal gating", () => {
  test("returns null before preferences are hydrated from server", () => {
    expect(
      resolveFirstRunModal({
        seenOnboarding: false,
        lastSeenVersion: null,
        currentVersion: "0.22.0",
        hydrated: false,
      }),
    ).toBeNull();
  });

  test("brand-new user sees onboarding ONLY (never stacked with whats-new)", () => {
    expect(
      resolveFirstRunModal({
        seenOnboarding: false,
        lastSeenVersion: null,
        currentVersion: "0.22.0",
        hydrated: true,
      }),
    ).toBe("onboarding");

    expect(
      resolveFirstRunModal({
        seenOnboarding: false,
        lastSeenVersion: "0.19.0",
        currentVersion: "0.22.0",
        hydrated: true,
      }),
    ).toBe("onboarding");
  });

  test("returning user on older version sees whats-new ONLY", () => {
    expect(
      resolveFirstRunModal({
        seenOnboarding: true,
        lastSeenVersion: "0.21.0",
        currentVersion: "0.22.0",
        hydrated: true,
      }),
    ).toBe("whats-new");

  });

  test("onboarded desk with no recorded version opens nothing and gets a baseline (no reopen on every load)", () => {
    const input = { seenOnboarding: true, lastSeenVersion: null, currentVersion: "0.24.0", hydrated: true } as const;
    expect(resolveFirstRunModal(input)).toBeNull();
    expect(firstRunBaselinePatch(input)).toEqual({ lastSeenVersion: "0.24.0" });
    // Once the baseline is saved, the next load is still silent and needs no further patch.
    const saved = { ...input, lastSeenVersion: "0.24.0" };
    expect(resolveFirstRunModal(saved)).toBeNull();
    expect(firstRunBaselinePatch(saved)).toBeNull();
  });

  test("no baseline before hydration, before onboarding, without a running version, or when one is recorded", () => {
    const base = { seenOnboarding: true, lastSeenVersion: null, currentVersion: "0.24.0", hydrated: true } as const;
    expect(firstRunBaselinePatch({ ...base, hydrated: false })).toBeNull();
    expect(firstRunBaselinePatch({ ...base, seenOnboarding: false })).toBeNull();
    expect(firstRunBaselinePatch({ ...base, currentVersion: null })).toBeNull();
    expect(firstRunBaselinePatch({ ...base, lastSeenVersion: "0.23.0" })).toBeNull();
  });

  test("returning user on current version sees nothing", () => {
    expect(
      resolveFirstRunModal({
        seenOnboarding: true,
        lastSeenVersion: "0.22.0",
        currentVersion: "0.22.0",
        hydrated: true,
      }),
    ).toBeNull();

    expect(
      resolveFirstRunModal({
        seenOnboarding: true,
        lastSeenVersion: "v0.22.0",
        currentVersion: "0.22.0",
        hydrated: true,
      }),
    ).toBeNull();
  });

  test("returns null for whats-new when server version is unavailable", () => {
    expect(
      resolveFirstRunModal({
        seenOnboarding: true,
        lastSeenVersion: "0.21.0",
        currentVersion: null,
        hydrated: true,
      }),
    ).toBeNull();
  });

  test("dismiss/complete patches set exact persisted fields", () => {
    expect(onboardingCompletePatch("0.22.0")).toEqual({
      seenOnboarding: true,
      lastSeenVersion: "0.22.0",
    });
    expect(onboardingCompletePatch("v0.22.0")).toEqual({
      seenOnboarding: true,
      lastSeenVersion: "0.22.0",
    });
    expect(onboardingCompletePatch(null)).toEqual({
      seenOnboarding: true,
      lastSeenVersion: null,
    });
    expect(whatsNewDismissPatch("0.22.0")).toEqual({
      lastSeenVersion: "0.22.0",
    });
  });

  test("normalizeVersion strips optional leading v and blanks", () => {
    expect(normalizeVersion("v0.22.0")).toBe("0.22.0");
    expect(normalizeVersion(" 0.22.0 ")).toBe("0.22.0");
    expect(normalizeVersion("")).toBeNull();
    expect(normalizeVersion(null)).toBeNull();
  });
});

describe("onboarding steps", () => {
  test("has exactly 6 spotlight tour steps matching product positioning and real selectors", () => {
    expect(ONBOARDING_STEPS).toHaveLength(6);
    expect(ONBOARDING_STEPS.map((s) => s.selector)).toEqual([
      '[data-tour="activity-rail"]',
      '[data-tour="search-bar"]',
      '[data-tour="nav-chat"]',
      '[data-tour="nav-autonomics"]',
      '[data-tour="inspector-toggle"]',
      '[data-tour="nav-settings"]',
    ]);
    expect(ONBOARDING_STEPS[0]!.title).toContain("Welcome to Cortex");
    expect(ONBOARDING_STEPS[0]!.body).toContain("transparent harness you control");
    expect(ONBOARDING_STEPS[1]!.title).toContain("Quick Jump");
    expect(ONBOARDING_STEPS[2]!.title).toContain("Tool Posture");
    expect(ONBOARDING_STEPS[3]!.title).toContain("Autonomics");
    expect(ONBOARDING_STEPS[4]!.title).toContain("Inspector");
    expect(ONBOARDING_STEPS[5]!.title).toContain("Parity");
  });

  test("clampOnboardingStep bounds navigation cleanly", () => {
    expect(clampOnboardingStep(-1)).toBe(0);
    expect(clampOnboardingStep(0)).toBe(0);
    expect(clampOnboardingStep(3)).toBe(3);
    expect(clampOnboardingStep(5)).toBe(5);
    expect(clampOnboardingStep(9)).toBe(5);
  });
});

describe("whats-new releases", () => {
  test("newest entry is 0.24.0 and its notes are its own (no fallback)", () => {
    expect(latestWhatsNew().version).toBe("0.24.0");
    expect(releaseForVersion("v0.24.0").version).toBe("0.24.0");
    expect(releaseMatchesVersion("0.24.0")).toBe(true);
    expect(releaseMatchesVersion("v0.23.0")).toBe(true);
  });

  test("releaseMatchesVersion is false when the notes are a fallback", () => {
    expect(releaseMatchesVersion("0.22.0")).toBe(false);
    expect(releaseMatchesVersion("9.99.9")).toBe(false);
    expect(releaseMatchesVersion("")).toBe(false);
    expect(releaseMatchesVersion(null)).toBe(false);
    expect(releaseMatchesVersion(undefined)).toBe(false);
  });

  test("contains real 0.23.0 release with honest grouped entries", () => {
    expect(WHATS_NEW_RELEASES.length).toBeGreaterThan(0);
    const rel = releaseForVersion("0.23.0");
    expect(rel.version).toBe("0.23.0");
    expect(rel.entries.length).toBeGreaterThanOrEqual(5);
    const kinds = new Set(rel.entries.map((e) => e.kind));
    expect(kinds.has("new")).toBe(true);
    expect(kinds.has("improved")).toBe(true);
    expect(kinds.has("fixed")).toBe(true);
    expect(releaseForVersion("v0.23.0").version).toBe("0.23.0");
    expect(releaseForVersion("0.22.0").version).toBe(latestWhatsNew().version);
    expect(releaseForVersion("9.99.9").version).toBe(latestWhatsNew().version);
  });
});
