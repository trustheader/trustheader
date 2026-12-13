import { expect, it } from "vitest";
import {
  expiryAlerts,
  selectorAlerts,
  selectorLifecycle,
} from "../../../src/alerting/evaluators/assessment";
import { projectSelectorSnapshotEvidence } from "../../../src/features/assessments/selector-health";

const now = new Date("2026-08-19T00:00:00Z");
const date = (days: number) => new Date(now.valueOf() + days * 86400000).toISOString();
const domain = "example.invalid";

it("distinguishes fresh rotations, retirement, revocation and inconclusive lookups", () => {
  const initial = {
    selector: "mail",
    observedAt: date(-400),
    state: "present" as const,
    answers: ["p=QUJD"],
  };
  const present = { ...initial, observedAt: date(-1) };
  const changed = { ...present, answers: ["p=REVG"] };
  const project = (
    latest: typeof present | (Omit<typeof present, "state"> & { state: "absent" | "unresolved" }),
  ) => {
    const [key] = projectSelectorSnapshotEvidence([initial, latest]);
    if (!key) throw new Error("missing selector");
    return key;
  };
  expect(selectorLifecycle(project(present), now)).toBe("active");
  expect(selectorLifecycle(project(changed), now)).toBe("rotating");
  expect(selectorLifecycle(project({ ...present, answers: ["p="] }), now)).toBe("revoked");
  expect(selectorLifecycle(project({ ...present, state: "absent", answers: [] }), now)).toBe(
    "retired",
  );
  expect(
    selectorLifecycle(project({ ...present, state: "unresolved", answers: [] }), now),
  ).toBeNull();
  expect(selectorLifecycle(project({ ...present, observedAt: date(-31) }), now)).toBeNull();
  expect(selectorAlerts(domain, [project(changed)], now).map((s) => s.eventType)).toEqual([
    "dkim-selector-lifecycle",
  ]);
  expect(selectorAlerts(domain, [project(present)], now)).toMatchObject([
    { eventType: "dkim-key-age", value: 400, severity: "critical" },
  ]);
});
it("flags short RSA keys and test mode independently", () => {
  const [key] = projectSelectorSnapshotEvidence([
    { selector: "mail", observedAt: date(-1), state: "present", answers: ["p=QUJD"] },
  ]);
  if (!key) throw new Error("missing selector");
  for (const [bits, testMode] of [
    [1024, false],
    [2048, true],
    [2048, false],
  ] as const) {
    const alerts = selectorAlerts(domain, [{ ...key, keyBits: bits, isTestMode: testMode }], now);
    expect(alerts.map((s) => s.eventType)).toEqual(
      bits === 1024 || testMode ? ["dkim-weak-key"] : [],
    );
  }
});
it("deduplicates within each certificate warning window and escalates across them", () => {
  const alerts = [31, 30, 15, 14, 8, 7, 0, -1].map(
    (days) => expiryAlerts(domain, { "mx.invalid": date(30) }, new Date(date(30 - days)))[0],
  );
  expect(alerts.map((a) => (a ? JSON.parse(a.detail ?? "{}").window : null))).toEqual([
    null,
    30,
    30,
    14,
    14,
    7,
    null,
    null,
  ]);
  expect(alerts[1]?.eventKey).toBe(alerts[2]?.eventKey);
  expect(alerts[2]?.eventKey).not.toBe(alerts[3]?.eventKey);
  expect(alerts[5]?.severity).toBe("critical");
});
