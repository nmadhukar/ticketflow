import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Clock, AlertTriangle, CheckCircle, ShieldAlert } from "lucide-react";
import { format } from "date-fns";

type TicketSlaInfo = {
  policy: { id: number; name: string } | null;
  state: "none" | "on_track" | "at_risk" | "breached" | "met";
  firstResponseDueAt: string | null;
  resolutionDueAt: string | null;
  firstResponseAt: string | null;
  firstResponseBreached: boolean;
  resolutionBreached: boolean;
  breachedAt: string | null;
  escalatedAt: string | null;
  minutesLeft: number | null;
};

function humanizeMinutes(minutes: number): string {
  const abs = Math.abs(minutes);
  if (abs < 60) return `${abs}m`;
  if (abs < 1440) return `${Math.floor(abs / 60)}h ${abs % 60 ? `${abs % 60}m` : ""}`.trim();
  return `${Math.floor(abs / 1440)}d ${Math.floor((abs % 1440) / 60)}h`;
}

/**
 * The SLA state of one ticket, inline in the ticket header. Fetches GET /api/tasks/:id/sla; a
 * ticket with no policy shows nothing (the component returns null), so the header stays unchanged
 * on an install with no SLA policies.
 */
export default function TicketSlaBadge({ ticketId }: { ticketId: number }) {
  const { data } = useQuery<TicketSlaInfo>({
    queryKey: [`/api/tasks/${ticketId}/sla`],
    retry: false,
    refetchInterval: 60_000,
  });
  if (!data || data.state === "none") return null;

  const { state, minutesLeft, resolutionDueAt, firstResponseDueAt, firstResponseAt, policy, escalatedAt } = data;

  if (state === "met") {
    return (
      <Badge variant="outline" className="gap-1 text-emerald-700 border-emerald-300" title={`SLA met (${policy?.name ?? "policy"})`}>
        <CheckCircle className="h-3 w-3" />
        SLA met
      </Badge>
    );
  }
  if (state === "breached") {
    return (
      <Badge variant="destructive" className="gap-1" title={`SLA breached (${policy?.name ?? "policy"})${escalatedAt ? " · escalated" : ""}`}>
        <ShieldAlert className="h-3 w-3" />
        SLA breached{escalatedAt ? " · escalated" : ""}
      </Badge>
    );
  }
  if (state === "at_risk") {
    return (
      <Badge variant="secondary" className="gap-1 text-amber-800 bg-amber-100 border-amber-300" title={`SLA at risk (${policy?.name ?? "policy"})`}>
        <AlertTriangle className="h-3 w-3" />
        SLA at risk{minutesLeft !== null ? ` · ${humanizeMinutes(minutesLeft)} left` : ""}
      </Badge>
    );
  }
  // on_track: show the nearest open clock.
  const due = !firstResponseAt && firstResponseDueAt ? firstResponseDueAt : resolutionDueAt;
  return (
    <Badge variant="outline" className="gap-1" title={`SLA on track (${policy?.name ?? "policy"})${due ? ` · due ${format(new Date(due), "MMM d, HH:mm")}` : ""}`}>
      <Clock className="h-3 w-3" />
      SLA{minutesLeft !== null ? ` · ${humanizeMinutes(minutesLeft)} left` : ""}
    </Badge>
  );
}
