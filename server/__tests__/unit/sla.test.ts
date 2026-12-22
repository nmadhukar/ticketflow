import {
  addMinutes,
  computeSlaState,
  pickPolicy,
  policyMatches,
  SLA_AT_RISK_MINUTES,
} from "../../services/sla/types";

const policy = (over: Partial<{ id: number; priority: string; category: string; isActive: boolean; isDefault: boolean }> = {}) => ({
  id: 1,
  priority: "*",
  category: "*",
  isActive: true,
  isDefault: false,
  ...over,
});

describe("SLA policy selection", () => {
  it("policyMatches: '*' matches anything, a concrete value must be equal", () => {
    expect(policyMatches({ priority: "*", category: "*" }, { priority: "urgent", category: "bug" })).toBe(true);
    expect(policyMatches({ priority: "urgent", category: "*" }, { priority: "urgent", category: "bug" })).toBe(true);
    expect(policyMatches({ priority: "urgent", category: "*" }, { priority: "low", category: "bug" })).toBe(false);
    expect(policyMatches({ priority: "*", category: "bug" }, { priority: "urgent", category: "bug" })).toBe(true);
    expect(policyMatches({ priority: "*", category: "bug" }, { priority: "urgent", category: "support" })).toBe(false);
  });

  it("pickPolicy: the most specific active match wins (priority+category > priority > category > any)", () => {
    const policies = [
      policy({ id: 1, priority: "*", category: "*" }),
      policy({ id: 2, priority: "urgent", category: "*" }),
      policy({ id: 3, priority: "urgent", category: "bug" }),
      policy({ id: 4, priority: "*", category: "bug" }),
    ];
    expect(pickPolicy(policies, { priority: "urgent", category: "bug" })?.id).toBe(3);
    expect(pickPolicy(policies, { priority: "urgent", category: "support" })?.id).toBe(2);
    expect(pickPolicy(policies, { priority: "low", category: "bug" })?.id).toBe(4);
    expect(pickPolicy(policies, { priority: "low", category: "support" })?.id).toBe(1);
  });

  it("pickPolicy: default breaks a tie, then oldest id; inactive policies are ignored", () => {
    const tie = [
      policy({ id: 10, priority: "urgent", category: "*" }),
      policy({ id: 11, priority: "urgent", category: "*", isDefault: true }),
    ];
    expect(pickPolicy(tie, { priority: "urgent", category: "bug" })?.id).toBe(11);
    expect(
      pickPolicy([policy({ id: 1, priority: "urgent", category: "*" })], { priority: "urgent", category: "bug" })?.id
    ).toBe(1);
    expect(
      pickPolicy([policy({ id: 1, priority: "urgent", category: "*", isActive: false })], {
        priority: "urgent",
        category: "bug",
      })
    ).toBeNull();
  });

  it("pickPolicy: no active policy returns null (SLA off for the ticket)", () => {
    expect(pickPolicy([], { priority: "urgent", category: "bug" })).toBeNull();
  });
});

describe("SLA clock state", () => {
  const now = new Date("2026-01-01T12:00:00Z");

  it("an open ticket within its targets is on_track, at_risk within the warning window, breached after", () => {
    const base = {
      createdAt: now,
      status: "open",
      firstResponseDueAt: now,
      resolutionDueAt: now,
      firstResponseAt: null,
      breachedAt: null,
      now,
    };
    const onTrack = computeSlaState({
      ...base,
      firstResponseDueAt: addMinutes(now, 120),
      resolutionDueAt: addMinutes(now, 240),
    });
    expect(onTrack.state).toBe("on_track");

    const atRisk = computeSlaState({
      ...base,
      firstResponseDueAt: addMinutes(now, SLA_AT_RISK_MINUTES - 1),
      resolutionDueAt: addMinutes(now, 240),
    });
    expect(atRisk.state).toBe("at_risk");

    const breached = computeSlaState({
      ...base,
      firstResponseDueAt: addMinutes(now, -1),
      resolutionDueAt: addMinutes(now, 240),
    });
    expect(breached.state).toBe("breached");
    expect(breached.firstResponseBreached).toBe(false); // no response yet, the clock simply passed
    expect(breached.minutesLeft).toBe(-1);
  });

  it("a stamped first response stops that clock; a late one marks firstResponseBreached", () => {
    const due = addMinutes(now, -30);
    const early = computeSlaState({
      createdAt: addMinutes(now, -120),
      status: "in_progress",
      firstResponseDueAt: due,
      resolutionDueAt: addMinutes(now, 120),
      firstResponseAt: addMinutes(now, -60),
      breachedAt: null,
      now,
    });
    expect(early.state).toBe("on_track");
    expect(early.firstResponseBreached).toBe(false);

    const late = computeSlaState({
      createdAt: addMinutes(now, -120),
      status: "in_progress",
      firstResponseDueAt: due,
      resolutionDueAt: addMinutes(now, 120),
      firstResponseAt: addMinutes(now, -10),
      breachedAt: null,
      now,
    });
    expect(late.state).toBe("breached");
    expect(late.firstResponseBreached).toBe(true);
  });

  it("a closed ticket is met when no breach was recorded, breached when it was", () => {
    const base = {
      createdAt: addMinutes(now, -600),
      status: "resolved",
      firstResponseDueAt: addMinutes(now, -500),
      resolutionDueAt: addMinutes(now, -60),
      firstResponseAt: addMinutes(now, -550),
      now,
    };
    expect(computeSlaState({ ...base, breachedAt: null }).state).toBe("met");
    expect(computeSlaState({ ...base, breachedAt: addMinutes(now, -60) }).state).toBe("breached");
  });

  it("no due dates at all means state none", () => {
    const state = computeSlaState({
      createdAt: now,
      status: "open",
      firstResponseDueAt: null,
      resolutionDueAt: null,
      firstResponseAt: null,
      breachedAt: null,
      now,
    });
    expect(state.state).toBe("none");
  });
});
