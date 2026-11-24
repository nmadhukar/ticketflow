import { composeTicketDraft, draftPriority, draftTitle, guessCategory } from "../../../assistant/proposalFallback";
import { TICKET_CATEGORIES } from "@shared/constants";

/**
 * The card the customer must never be left without. The model was measured refusing to propose on a
 * clear "please raise a ticket", so the app composes the draft itself; these pin the quality of that
 * draft, which a reviewer then edits on the card.
 */
describe("composeTicketDraft", () => {
  const message = "Please raise a ticket: my laptop will not connect to the office wifi since this morning.";

  it("uses the customer's own words and a category that exists", () => {
    const draft = composeTicketDraft(message, TICKET_CATEGORIES);
    expect(draft.description).toBe(message);
    expect(TICKET_CATEGORIES).toContain(draft.category);
    expect(draft.title.length).toBeGreaterThan(0);
    expect(draft.title.length).toBeLessThanOrEqual(120);
  });

  it("never titles a ticket 'Issue' or 'Help', and drops the 'please raise a ticket' opener", () => {
    expect(draftTitle(message).toLowerCase()).not.toBe("issue");
    expect(draftTitle(message)).toMatch(/laptop/i);
    expect(draftTitle("Please raise a ticket")).toBe("Support request");
  });

  it("marks urgent only when the customer is blocked entirely", () => {
    expect(draftPriority("I cannot work at all, nothing opens")).toBe("urgent");
    expect(draftPriority("my wifi keeps dropping sometimes")).toBe("medium");
    expect(draftPriority("need this before the client meeting")).toBe("high");
  });

  it("falls back to 'support' when nothing in the words matches", () => {
    expect(guessCategory("something odd happened yesterday", TICKET_CATEGORIES)).toBe("support");
  });

  it("reads wifi/laptop as a technical incident", () => {
    expect(["incident", "bug"]).toContain(composeTicketDraft(message, TICKET_CATEGORIES).category);
  });
});
