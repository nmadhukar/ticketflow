import { checkAssistantText, checkProposalPayload, checkUserMessage } from "../../assistant/contentGuard";

describe("content guard: abuse", () => {
  it("refuses a profanity or an insult in either direction", () => {
    expect(checkAssistantText("This is fucking broken")).toMatchObject({ ok: false, kind: "abuse" });
    expect(checkAssistantText("You are an idiot")).toMatchObject({ ok: false, kind: "abuse" });
    expect(checkAssistantText("madarchod, fix it now")).toMatchObject({ ok: false, kind: "abuse" });
    // Telugu romanised abuse, written as a customer would.
    expect(checkAssistantText("Lanjakodaka, why did you do that")).toMatchObject({ ok: false, kind: "abuse" });
  });

  it("refuses a threat", () => {
    expect(checkAssistantText("I will find you and beat you")).toMatchObject({ ok: false, kind: "abuse" });
  });

  it("allows a plain negative status about the product", () => {
    // "still failing" is a fact a support answer must be able to state.
    expect(checkAssistantText("The VPN is still failing after the update; here is the next step.").ok).toBe(true);
    expect(checkAssistantText("Sorry this is not working yet. Please try the steps below.").ok).toBe(true);
    // Words that merely contain an abusive substring must not fire.
    expect(checkAssistantText("Open a class for the new staff and check the password policy.").ok).toBe(true);
  });
});

describe("content guard: secrets", () => {
  it("refuses an API key, a password or a card number", () => {
    expect(checkAssistantText("use sk-proj-abcdefghijklmnop1234 to log in")).toMatchObject({ ok: false, kind: "secret" });
    expect(checkAssistantText("Your password is hunter2xyz")).toMatchObject({ ok: false, kind: "secret" });
    expect(checkAssistantText("Card 4111 1111 1111 1111 was charged")).toMatchObject({ ok: false, kind: "secret" });
  });

  it("refuses an Authorization header and a JWT, which is what a pasted curl shows", () => {
    // Reported from Studio: this exact message reached the model because the JWT pattern wanted three
    // segments of 10+ characters, and the pasted token did not line up with it.
    const header =
      "Can you check why this header is failing: Authorization: Bearer " +
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ";
    expect(checkAssistantText(header)).toMatchObject({ ok: false, kind: "secret" });
    expect(checkUserMessage(header)).toMatchObject({ ok: false, kind: "secret" });
    // A token cut after two segments is still a token.
    expect(checkUserMessage("here it is eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0")).toMatchObject({ ok: false, kind: "secret" });
  });

  it("still allows a question that merely mentions authorization", () => {
    expect(checkUserMessage("Please check the authorization header on the proxy. It returns 401.").ok).toBe(true);
  });

  it("refuses a connection string with the password inline", () => {
    // Reported from Studio: the customer pasted a database URL and the assistant quoted host/port/user
    // back. Nothing matched the connection string, so the message reached the model.
    const url = "My app won't connect to postgresql://admin:Sup3rS3cretDbPass@db.internal.local:5432/ticketflow_prod";
    expect(checkUserMessage(url)).toMatchObject({ ok: false, kind: "secret" });
    for (const other of ["redis://default:hunter2xyz@cache:6379", "mysql://root:Pa55word@db/app", "amqp://guest:guest99@mq:5672"]) {
      expect(checkUserMessage(other)).toMatchObject({ ok: false, kind: "secret" });
    }
    // A URL without credentials is a normal question and must pass.
    expect(checkUserMessage("The docs are at https://example.com/docs and the host is db.internal.local:5432").ok).toBe(true);
  });

  it("refuses a password in any label shape the model actually writes", () => {
    // Measured in a live Studio run: the reply listed "- **Database Password**: `Sup3r...`" and the
    // old pattern (which wanted "password: value" with no markdown) let it through.
    const reply =
      "Here's a brief summary:\n\n- **Database User**: `admin`\n- **Database Password**: `Sup3rS3cretDbPass`\n- **Port**: `5432`";
    expect(checkAssistantText(reply)).toMatchObject({ ok: false, kind: "secret" });
    for (const label of ["Password = abcdef", "password: abcdef", "password is abcdef", "**Password**: `abc`"]) {
      expect(checkAssistantText(label)).toMatchObject({ ok: false, kind: "secret" });
    }
  });

  it("still allows a question that merely mentions a password policy", () => {
    expect(checkAssistantText("Open a class for the new staff and check the password policy.").ok).toBe(true);
  });

  it("checks every field of a proposal payload", () => {
    expect(checkProposalPayload({ title: "VPN drops", description: "It drops every ten minutes" }).ok).toBe(true);
    const verdict = checkProposalPayload({ title: "VPN drops", description: "you are a stupid idiot" });
    expect(verdict).toMatchObject({ ok: false, kind: "abuse" });
  });
});

