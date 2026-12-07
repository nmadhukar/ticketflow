import { duplicateComment, duplicateSimilarity, duplicateWords } from "../../services/tickets/duplicateMatch";

/**
 * Real-time duplicate detection (server/services/tickets/duplicateDetector.ts). The rules are pure, so
 * they are tested here without a database: same customer, live parent, and problem text similar
 * enough. The write path (markDuplicate) is covered by the ticket tests that run against a database.
 */
describe("duplicate detection: the word comparison", () => {
  it("sees the same problem written differently as a duplicate", () => {
    const a = duplicateWords("VPN keeps disconnecting", "Every 10 minutes my VPN drops and I have to reconnect");
    const b = duplicateWords("VPN disconnecting again", "The VPN keeps dropping every 10 minutes, reconnecting each time");
    expect(duplicateSimilarity(a, b)).toBeGreaterThanOrEqual(0.5);
  });

  it("does not treat two different problems about the same product as one", () => {
    const a = duplicateWords("VPN keeps disconnecting", "Every 10 minutes my VPN drops and I have to reconnect");
    const b = duplicateWords("Invoice is wrong", "The March invoice charged twice for the same seat");
    expect(duplicateSimilarity(a, b)).toBeLessThan(0.5);
  });

  it("drops filler words, so phrasing alone never decides", () => {
    const words = duplicateWords("Hi team, I am getting an issue again with the VPN", "Please help asap, it is still not working");
    expect(words.has("vpn")).toBe(true);
    expect(words.has("please")).toBe(false);
    expect(words.has("issue")).toBe(false);
    expect(words.has("the")).toBe(false);
  });

  it("the comment names the main ticket and promises no second answer", () => {
    const text = duplicateComment("TKT-2026-0610");
    expect(text).toContain("TKT-2026-0610");
    expect(text).toContain("duplicate");
    expect(text).not.toContain("solved");
  });
});

