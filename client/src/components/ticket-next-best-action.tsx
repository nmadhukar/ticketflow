import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sparkles, ArrowRight, GitMerge, AlertTriangle, Clock, Search, Reply } from "lucide-react";

/**
 * The PROACTIVE Next Best Action card (idea 5).
 *
 * It fetches itself as soon as a staff member opens a ticket - nobody asks the assistant anything -
 * and shows ONE ready-to-click suggestion: a proven fix to answer with, a live duplicate to merge,
 * a stale ticket to escalate, or a plain "work it by hand". Every suggestion comes from
 * /api/next-best-action/:id, which is the same deterministic logic as the MCP next_best_action
 * tool (server/services/tickets/nextBestAction.ts): no model call, so it is fast, repeatable and
 * never invents a ticket.
 *
 * A customer never sees this (the route is staff-only), and nothing here writes: the buttons jump
 * the staff member to the right action, and the existing proposal/confirm flow still guards any
 * change.
 */

export interface NextAction {
  action: "answer" | "merge" | "escalate" | "reply" | "review";
  headline: string;
  evidence: string[];
  confidence: number;
}

export interface NextBestAction {
  ticketNumber: string;
  status: string;
  priority: string;
  awaitingFirstReply: boolean;
  daysSinceActivity: number | null;
  actions: NextAction[];
}

/** Visuals per action: an icon, a colour and a button label. */
const LOOK = {
  answer: { icon: Search, tone: "border-emerald-300 bg-emerald-50", badge: "bg-emerald-600", label: "Answer now", toneText: "text-emerald-700" },
  merge: { icon: GitMerge, tone: "border-sky-300 bg-sky-50", badge: "bg-sky-600", label: "Merge duplicate", toneText: "text-sky-700" },
  escalate: { icon: AlertTriangle, tone: "border-rose-300 bg-rose-50", badge: "bg-rose-600", label: "Escalate", toneText: "text-rose-700" },
  reply: { icon: Reply, tone: "border-amber-300 bg-amber-50", badge: "bg-amber-600", label: "Follow up", toneText: "text-amber-700" },
  review: { icon: Clock, tone: "border-muted", badge: "bg-muted-foreground", label: "Open ticket", toneText: "text-muted-foreground" },
} as const;

export default function NextBestActionCard({
  ticketId,
  onAction,
}: {
  ticketId: number;
  /** What a button does: scroll to the comment box, open the linked duplicate, or nothing. */
  onAction?: (action: NextAction) => void;
}) {
  const { data, isLoading, isError } = useQuery<NextBestAction>({
    // Fetches on mount, by design: the suggestion is there before the staff member looks for it.
    queryKey: [`/api/next-best-action/${ticketId}`],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/next-best-action/${ticketId}`);
      return res.json();
    },
    retry: false,
    staleTime: 60_000,
  });

  // A 403 (customer) or any failure is silent: the card simply is not there.
  if (isError || (!isLoading && !data)) return null;

  if (isLoading) {
    return (
      <Card className="border-dashed">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <Sparkles className="h-4 w-4" />
            Checking what to do next…
          </CardTitle>
        </CardHeader>
      </Card>
    );
  }

  const top = data!.actions[0];
  const look = LOOK[top.action] ?? LOOK.review;
  const Icon = look.icon;

  return (
    <Card className={`${look.tone}`} aria-label="Next best action">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between gap-2 text-sm font-semibold">
          <span className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" />
            Next best action
          </span>
          {top.action !== "review" && (
            <Badge className={`${look.badge} text-white`}>{Math.round(top.confidence * 100)}%</Badge>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-start gap-2">
          <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${look.toneText}`} />
          <p className="text-sm font-medium leading-snug">{top.headline}</p>
        </div>

        {top.evidence.length > 0 && (
          <ul className="space-y-1 pl-6 text-xs text-muted-foreground">
            {top.evidence.map((line, i) => (
              <li key={i} className="list-disc">{line}</li>
            ))}
          </ul>
        )}

        {/* The rest of the ranked list, so a manager sees every option without another lookup. */}
        {data!.actions.length > 1 && (
          <div className="flex flex-wrap gap-1 pl-6">
            {data!.actions.slice(1).map((next, i) => (
              <Badge key={i} variant="outline" className="text-[11px] font-normal">
                then: {next.action}
              </Badge>
            ))}
          </div>
        )}

        {top.action !== "review" && (
          <Button size="sm" className="w-full" onClick={() => onAction?.(top)}>
            {look.label}
            <ArrowRight className="ml-1 h-4 w-4" />
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
