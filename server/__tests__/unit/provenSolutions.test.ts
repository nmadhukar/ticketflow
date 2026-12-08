import { provenSolutionSimilarity } from "../../services/tickets/provenSolutionsRanking";

/**
 * The cross-ticket "proven solutions" memory. The ranking is pure and deterministic, so it can be
 * pinned without a database or a model; the guards are pinned for the early-return paths. The
 * database-backed query itself is exercised by the integration suite (it reuses ticketVisibilityWhere,
 * the one access rule, so a caller only ever sees resolutions from tickets they can already open).
 */

describe("proven solutions: deterministic ranking", () => {
  const query = "invoice export fails with a timeout";

  it("scores a same-problem ticket high and a different problem zero", () => {
    const same = provenSolutionSimilarity(query, "Invoice export timeout on month-end close");
    const different = provenSolutionSimilarity(query, "VPN will not connect on Windows");
    expect(same).toBeGreaterThanOrEqual(0.6);
    expect(different).toBe(0);
  });

  it("is stable: the same inputs always give the same score (no model, no randomness)", () => {
    const text = "Invoice export fails with a timeout when the month is large";
    expect(provenSolutionSimilarity(query, text)).toBe(provenSolutionSimilarity(query, text));
  });

  it("ignores very short words and is case-insensitive", () => {
    expect(provenSolutionSimilarity("SSO login loop", "SSO LOGIN LOOP after password reset")).toBeGreaterThan(0.6);
    // "to" / "a" (under 3 chars) are not tokens, so they never inflate a score.
    expect(provenSolutionSimilarity("a to", "a to at")).toBe(0);
  });

  it("a longer ticket can still match a short query (score is over the query size)", () => {
    const long = "invoice export timeout ".repeat(50);
    expect(provenSolutionSimilarity(query, long)).toBeGreaterThanOrEqual(0.6);
  });
});

describe("proven solutions: guards (no database touched)", () => {
  it("an empty query scores zero against anything", () => {
    expect(provenSolutionSimilarity("   ", "invoice export timeout")).toBe(0);
  });
});
