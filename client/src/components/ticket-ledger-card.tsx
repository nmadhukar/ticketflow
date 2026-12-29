import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RefreshCw, FileText, Lightbulb, ArrowRight, HelpCircle, XCircle, Clock } from "lucide-react";

/**
 * The Continuity Ledger "Case file" card (Agent Continuity Ledger, Idea 6).
 *
 * A staff-internal, structured case file per ticket: summary, current hypothesis, next best step,
 * open questions, tried-and-failed fixes and a short timeline. Each item cites the comment/history
 * row it came from. Self-fetching; staff only (the API answers 403 for customers, and the card
 * hides silently). Read-only: the only action is "Refresh", which asks the sidecar to update it.
 */

interface LedgerCitation {
  kind: "comment" | "history";
  id: number;
}
interface LedgerItem {
  text: string;
  citation: LedgerCitation;
  at: string;
}
interface LedgerTimelineEntry {
  at: string;
  actor: string;
  what: string;
  citation: LedgerCitation;
}
export interface TicketLedger {
  version: 1;
  ticketNumber: string;
  ticketId: number;
  updatedAt: string;
  lastEventId: number;
  summary: string;
  currentHypothesis: string | null;
  nextBestStep: string | null;
  openQuestions: LedgerItem[];
  triedAndFailed: LedgerItem[];
  timeline: LedgerTimelineEntry[];
}

type LedgerResponse =
  | { available: true; ledger: TicketLedger }
  | { available: false; unavailable: string };

const citeLabel = (c: LedgerCitation) => `${c.kind === "comment" ? "Comment" : "History"} #${c.id}`;

function relativeTime(iso: string): string {
  const secs = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

export default function TicketLedgerCard({ ticketId }: { ticketId: number }) {
  const queryClient = useQueryClient();
  const queryKey = [`/api/ticket-ledger/${ticketId}`];

  const { data, isLoading, isError } = useQuery<LedgerResponse>({
    queryKey,
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/ticket-ledger/${ticketId}`);
      return res.json();
    },
    retry: false,
    staleTime: 30_000,
  });

  const refresh = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/ticket-ledger/${ticketId}/refresh`);
      return res.json();
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  // A customer (403) or a disabled feature: the card simply is not there.
  if (isError) return null;

  const loading = isLoading || refresh.isPending;
  const ledger = data?.available ? data.ledger : null;

  return (
    <Card className="border-dashed" aria-label="Case file">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between gap-2 text-sm font-semibold">
          <span className="flex items-center gap-2">
            <FileText className="h-4 w-4" />
            Case file
            {ledger && (
              <span className="text-xs font-normal text-muted-foreground">· staff-only · updated {relativeTime(ledger.updatedAt)}</span>
            )}
          </span>
          <Button size="sm" variant="ghost" disabled={loading} onClick={() => refresh.mutate()} aria-label="Refresh case file">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </Button>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {isLoading && <p className="text-xs text-muted-foreground">Loading case file…</p>}

        {!isLoading && !ledger && (
          <p className="text-xs text-muted-foreground">
            {refresh.isPending
              ? "Updating case file…"
              : "No case file yet. It is built from the ticket's comments and history; use Refresh to build it now."}
          </p>
        )}

        {ledger && (
          <>
            <p className="font-medium leading-snug">{ledger.summary}</p>

            {ledger.currentHypothesis && (
              <div className="flex items-start gap-2">
                <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <div>
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">Current hypothesis</p>
                  <p>{ledger.currentHypothesis}</p>
                </div>
              </div>
            )}

            {ledger.nextBestStep && (
              <div className="flex items-start gap-2">
                <ArrowRight className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                <div>
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">Next best step</p>
                  <p>{ledger.nextBestStep}</p>
                </div>
              </div>
            )}

            {ledger.openQuestions.length > 0 && (
              <div>
                <p className="flex items-center gap-1 text-xs uppercase tracking-wide text-muted-foreground">
                  <HelpCircle className="h-3.5 w-3.5" /> Open questions
                </p>
                <ul className="mt-1 space-y-1">
                  {ledger.openQuestions.map((item, i) => (
                    <li key={i} className="flex items-start gap-2">
                      <span className="flex-1">{item.text}</span>
                      <Badge variant="outline" className="shrink-0 text-[10px] font-normal">{citeLabel(item.citation)}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {ledger.triedAndFailed.length > 0 && (
              <div>
                <p className="flex items-center gap-1 text-xs uppercase tracking-wide text-muted-foreground">
                  <XCircle className="h-3.5 w-3.5" /> Tried and failed
                </p>
                <ul className="mt-1 space-y-1">
                  {ledger.triedAndFailed.map((item, i) => (
                    <li key={i} className="flex items-start gap-2">
                      <span className="flex-1">{item.text}</span>
                      <Badge variant="outline" className="shrink-0 text-[10px] font-normal">{citeLabel(item.citation)}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {ledger.timeline.length > 0 && (
              <div>
                <p className="flex items-center gap-1 text-xs uppercase tracking-wide text-muted-foreground">
                  <Clock className="h-3.5 w-3.5" /> Timeline
                </p>
                <ul className="mt-1 space-y-1">
                  {ledger.timeline.map((entry, i) => (
                    <li key={i} className="flex items-start gap-2">
                      <span className="flex-1">
                        <span className="text-muted-foreground">{entry.actor}: </span>
                        {entry.what}
                      </span>
                      <Badge variant="outline" className="shrink-0 text-[10px] font-normal">{citeLabel(entry.citation)}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
