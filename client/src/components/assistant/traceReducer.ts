/**
 * The live trace's state reducer, kept in its own module (no React, no CopilotKit import) so the
 * behaviour can be tested without jsdom. The hook (LiveThinkingPane.tsx) is only the wiring.
 */
export interface TraceStep {
  id: string;
  name: string;
  status: "running" | "done";
}

/** Adds the keys a given AG-UI event advances: a running step or a finished one. */
export function nextStep(steps: TraceStep[], next: { id: string; name?: string; status: "running" | "done" }): TraceStep[] {
  const existing = steps.find((s) => s.id === next.id);
  if (existing) {
    // A "done" never regresses a running step, and a duplicate start is ignored.
    if (existing.status === "done" || next.status === "running") return steps;
    return steps.map((s) => (s.id === next.id ? { ...s, status: "done" } : s));
  }
  return [...steps, { id: next.id, name: next.name ?? "", status: next.status }];
}
