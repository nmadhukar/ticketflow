import { asksForTicket, newestUserText, toolsForTicketRequest } from "../../../mastra/agents/propose-first";

/**
 * The failure these guard, seen in the running copilot: the customer typed "please raise a ticket",
 * the model called get_ticket(1), get_ticket(2) ... search_knowledge, burned every step, and the turn
 * ended with no reply and no proposal card. Prompt rules did not stop it; offering the model nothing
 * to explore with on that turn does.
 */
describe("asksForTicket", () => {
  it("recognises the ways a customer asks for a ticket", () => {
    for (const message of [
      "Please raise a ticket: my laptop will not connect to the office wifi since this morning.",
      "can you create a ticket for me",
      "open a new ticket about the printer",
      "I want to escalate this issue to your team",
      "log a request please",
      "new ticket",
      "naaku oka ticket kavali",
    ]) {
      expect({ message, asked: asksForTicket(message) }).toEqual({ message, asked: true });
    }
  });

  it("leaves ordinary questions alone", () => {
    for (const message of [
      "What is the status of my last ticket?",
      "How do I reset my password?",
      "My invoice shows a duplicate charge",
      "the steps did not work, what else can I try?",
    ]) {
      expect({ message, asked: asksForTicket(message) }).toEqual({ message, asked: false });
    }
  });
});

describe("toolsForTicketRequest", () => {
  const tools = {
    ticketflow_propose_ticket: { id: "propose" },
    ticketflow_get_ticket: { id: "get" },
    ticketflow_search_knowledge: { id: "search" },
    ticketflow_list_tickets: { id: "list" },
  };

  it("offers the proposal and the one read a follow-up needs, and nothing to wander off with", () => {
    expect(Object.keys(toolsForTicketRequest(tools)).sort()).toEqual([
      "ticketflow_get_ticket",
      "ticketflow_propose_ticket",
    ]);
  });

  it("falls back to every tool rather than an empty set when the names do not match", () => {
    const renamed = { proposeTicket: { id: "propose" }, get_ticket: { id: "get" } };
    expect(toolsForTicketRequest(renamed)).toEqual(renamed);
  });
});

describe("newestUserText", () => {
  it("reads the latest user message from a string or content parts, ignoring assistant turns", () => {
    expect(newestUserText([{ role: "user", content: "hi" }])).toBe("hi");
    expect(
      newestUserText([
        { role: "assistant", content: "earlier" },
        { role: "user", content: [{ type: "text", text: "raise a ticket" }] },
      ]),
    ).toBe("raise a ticket");
    expect(newestUserText("not an array")).toBe("");
    expect(newestUserText([])).toBe("");
  });
});
