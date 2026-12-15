import { Badge } from "@/components/ui/badge";

/**
 * The card for a reopen postmortem (server/assistant/postmortem.ts, tool `reopen_postmortem`).
 *
 * WHY IT IS READ-ONLY. A ProposalCard asks the user to decide on a write. This one has nothing to
 * confirm: the analysis is already done, and the "decision" is which tool to open next. So it shows
 * the cause, the evidence the verdict rests on, and one link the agent can act on - and it never
 * offers a button that writes anything.
 *
 * WHAT IT MUST NOT DO. Overstate itself. Two things make a postmortem honest, and both are rendered:
 *
 *   - `rulesOnly`: no judge could be asked, so the verdict rests on rules alone. A reader who sees a
 *     confident-looking cause must also see that no model graded it.
 *   - "no saved run": the sidecar had nothing to analyse. This is a real answer, not an error, and it
 *     is shown as one - never as "all clear", which would be the one genuinely dangerous mistake.
 *
 * The parser follows parseProposal (ProposalCard.tsx) exactly, for the same reason: the MCP and
 * agent layers each wrap a tool result once more, and a card that only reads one shape renders
 * nothing.
 */
export interface PostmortemView {
  available: true;
  ticketNumber: string;
  likelyCause: "fabricated" | "ungrounded" | "wrong-fix" | "incomplete" | "no-answer";
  suggestedNextTool: "search_proven_solutions" | "search_knowledge" | "next_best_action" | "get_ticket";
  headline: string;
  originalAnswerFindings: Array<{ source: string; detail: string }>;
  rulesOnly: boolean;
  note: string;
}

/** The "nothing to analyse" answer. Kept a separate type so it cannot be read as a pass. */
export interface PostmortemUnavailableView {
  available: false;
  unavailable: string;
}

export type PostmortemResultView = PostmortemView | PostmortemUnavailableView;

const CAUSES = new Set<PostmortemView["likelyCause"]>(["fabricated", "ungrounded", "wrong-fix", "incomplete", "no-answer"]);
const NEXT_TOOLS = new Set<PostmortemView["suggestedNextTool"]>([
  "search_proven_solutions",
  "search_knowledge",
  "next_best_action",
  "get_ticket",
]);

/** A cause is only a cause if it is one we know: an unknown value is not rendered as a verdict. */
function isKnownCause(value: unknown): value is PostmortemView["likelyCause"] {
  return typeof value === "string" && CAUSES.has(value as PostmortemView["likelyCause"]);
}

function isKnownTool(value: unknown): value is PostmortemView["suggestedNextTool"] {
  return typeof value === "string" && NEXT_TOOLS.has(value as PostmortemView["suggestedNextTool"]);
}

/** Finds the postmortem in a tool result, however the MCP and agent layers wrapped it. */
export function parsePostmortem(result: unknown, depth = 0): PostmortemResultView | null {
  if (depth > 8 || result == null) return null;
  if (typeof result === "string") {
    try {
      return parsePostmortem(JSON.parse(result), depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(result)) {
    for (const item of result) {
      const found = parsePostmortem(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof result !== "object") return null;
  const obj = result as Record<string, unknown>;

  // The "no saved run" answer: a deliberate result, not a failure.
  if (obj.available === false && typeof obj.unavailable === "string") {
    return { available: false, unavailable: obj.unavailable };
  }
  // A real analysis. Every field the card needs must be present and be the right thing: half a
  // postmortem is not a postmortem, and rendering one would invent certainty.
  if (
    obj.available === true &&
    isKnownCause(obj.likelyCause) &&
    isKnownTool(obj.suggestedNextTool) &&
    typeof obj.headline === "string" &&
    Array.isArray(obj.originalAnswerFindings)
  ) {
    return {
      available: true,
      ticketNumber: typeof obj.ticketNumber === "string" ? obj.ticketNumber : "",
      likelyCause: obj.likelyCause,
      suggestedNextTool: obj.suggestedNextTool,
      headline: obj.headline,
      originalAnswerFindings: obj.originalAnswerFindings
        .filter((f): f is { source: string; detail: string } => !!f && typeof f === "object" && typeof (f as { detail?: unknown }).detail === "string")
        .map((f) => ({ source: typeof f.source === "string" ? f.source : "finding", detail: f.detail })),
      rulesOnly: obj.rulesOnly === true,
      note: typeof obj.note === "string" ? obj.note : "",
    };
  }
  for (const key of ["structuredContent", "content", "text", "result"]) {
    const found = parsePostmortem(obj[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/** The one-line label per cause: what went wrong, in a support agent's words. */
const CAUSE_LABEL: Record<PostmortemView["likelyCause"], string> = {
  fabricated: "Made something up",
  ungrounded: "Answered from nothing",
  "wrong-fix": "Fix did not work",
  incomplete: "Answer was thin",
  "no-answer": "Never replied",
};

/** A short, non-alarming label per cause: the badge's tone only hints, it never alarms. */
function causeVariant(cause: PostmortemView["likelyCause"]): "destructive" | "secondary" | "outline" {
  if (cause === "fabricated") return "destructive";
  if (cause === "wrong-fix" || cause === "ungrounded") return "secondary";
  return "outline";
}

/** What the agent should do next, phrased as a step rather than a tool name. */
const NEXT_STEP: Record<PostmortemView["suggestedNextTool"], string> = {
  search_proven_solutions: "Look for a different proven fix in closed tickets.",
  search_knowledge: "Search the knowledge base for a real write-up.",
  next_best_action: "Start from next best action on this ticket.",
  get_ticket: "Re-read the ticket and its history first.",
};

export function PostmortemCard({ postmortem }: { postmortem: PostmortemResultView }) {
  const title = postmortem.available ? "Why did this ticket come back?" : "No saved conversation to analyse";

  return (
    <div className="my-2 rounded-lg border bg-card p-3 text-sm" data-testid="assistant-postmortem">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <p className="font-medium">{title}</p>
        {postmortem.available && (
          <Badge variant={causeVariant(postmortem.likelyCause)}>{CAUSE_LABEL[postmortem.likelyCause]}</Badge>
        )}
      </div>

      {!postmortem.available ? (
        <p className="text-xs text-muted-foreground">
          The conversation that answered this ticket was not saved, so there is nothing to grade.
          {" "}This is not an all-clear: work the ticket as usual. Nothing was changed.
        </p>
      ) : (
        <>
          <p className="mb-2 text-muted-foreground">{postmortem.headline}</p>

          {postmortem.originalAnswerFindings.length > 0 && (
            <ul className="mb-2 space-y-1 text-xs text-muted-foreground">
              {postmortem.originalAnswerFindings.map((finding, index) => (
                <li key={`${finding.source}-${index}`}>
                  <span className="font-medium text-foreground">{finding.source}</span>: {finding.detail}
                </li>
              ))}
            </ul>
          )}

          <p className="mb-2 text-xs">
            <span className="font-medium">Next step:</span> {NEXT_STEP[postmortem.suggestedNextTool]}
          </p>

          {/* The honesty line. Always shown, and always last: what this verdict is, and is not. */}
          <p className="text-xs text-muted-foreground" data-testid="assistant-postmortem-note">
            {postmortem.rulesOnly && (
              <span className="font-medium text-destructive">Rules only: no judge model was available to grade the answer. </span>
            )}
            {postmortem.note}
          </p>
        </>
      )}
    </div>
  );
}
