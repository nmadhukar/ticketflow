import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { toast } from "@/hooks/use-toast";
import { TICKET_CATEGORIES, TICKET_PRIORITIES } from "@shared/constants";
import { Trash2, Plus } from "lucide-react";

type SlaPolicyRow = {
  id: number;
  name: string;
  description: string | null;
  priority: string;
  category: string;
  firstResponseMinutes: number;
  resolutionMinutes: number;
  isActive: boolean;
  isDefault: boolean;
  escalateToUserId: string | null;
  escalateToTeamId: number | null;
  escalateToUserIdName: string | null;
  escalateToTeamIdName: string | null;
};

type SlaDraft = {
  name: string;
  description: string;
  priority: string;
  category: string;
  firstResponseMinutes: number;
  resolutionMinutes: number;
  isActive: boolean;
  isDefault: boolean;
};

const EMPTY_DRAFT: SlaDraft = {
  name: "",
  description: "",
  priority: "*",
  category: "*",
  firstResponseMinutes: 240,
  resolutionMinutes: 2880,
  isActive: true,
  isDefault: false,
};

/** "240" -> "4h", "2880" -> "2d": the settings table reads faster in hours/days. */
function formatMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "—";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

const SlaTab = () => {
  const [draft, setDraft] = useState<SlaDraft>(EMPTY_DRAFT);
  const [editing, setEditing] = useState<number | null>(null);

  const { data: policies, isLoading } = useQuery<SlaPolicyRow[]>({
    queryKey: ["/api/admin/sla-policies"],
    retry: false,
  });

  useEffect(() => {
    if (editing !== null && policies) {
      const p = policies.find((x) => x.id === editing);
      if (p) {
        setDraft({
          name: p.name,
          description: p.description ?? "",
          priority: p.priority,
          category: p.category,
          firstResponseMinutes: p.firstResponseMinutes,
          resolutionMinutes: p.resolutionMinutes,
          isActive: p.isActive,
          isDefault: p.isDefault,
        });
      }
    }
  }, [editing, policies]);

  const savePolicy = useMutation({
    mutationFn: async () => {
      const body = {
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        priority: draft.priority,
        category: draft.category,
        firstResponseMinutes: Number(draft.firstResponseMinutes),
        resolutionMinutes: Number(draft.resolutionMinutes),
        isActive: draft.isActive,
        isDefault: draft.isDefault,
      };
      if (editing !== null) {
        const res = await apiRequest("PUT", `/api/admin/sla-policies/${editing}`, body);
        return res.json();
      }
      const res = await apiRequest("POST", "/api/admin/sla-policies", body);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/sla-policies"] });
      toast({
        title: editing !== null ? "SLA policy updated" : "SLA policy created",
        description: "New tickets that match this policy will use it.",
      });
      setDraft(EMPTY_DRAFT);
      setEditing(null);
    },
    onError: (error: Error) => {
      toast({ title: "Could not save the SLA policy", description: error.message, variant: "destructive" });
    },
  });

  const deletePolicy = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/admin/sla-policies/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/sla-policies"] });
      toast({ title: "SLA policy deleted" });
    },
    onError: (error: Error) => {
      toast({ title: "Could not delete the SLA policy", description: error.message, variant: "destructive" });
    },
  });

  const onEdit = (p: SlaPolicyRow) => {
    setEditing(p.id);
    setDraft({
      name: p.name,
      description: p.description ?? "",
      priority: p.priority,
      category: p.category,
      firstResponseMinutes: p.firstResponseMinutes,
      resolutionMinutes: p.resolutionMinutes,
      isActive: p.isActive,
      isDefault: p.isDefault,
    });
  };

  const canSave = draft.name.trim().length > 0 && draft.firstResponseMinutes > 0 && draft.resolutionMinutes > 0;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>SLA policies</CardTitle>
          <CardDescription>
            How long a ticket may wait for a staff response and for resolution. A ticket picks the most
            specific active policy that matches its priority and category. Breached tickets are escalated
            every five minutes; a ticket whose policy names a team is handed to that team.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="text-sm text-muted-foreground">Loading SLA policies…</p>
          ) : !policies || policies.length === 0 ? (
            <p className="text-sm text-muted-foreground">No SLA policies yet. Add one below.</p>
          ) : (
            <div className="space-y-3">
              {policies.map((p) => (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{p.name}</span>
                      {p.isDefault && <Badge variant="secondary">Default</Badge>}
                      {!p.isActive && <Badge variant="outline">Inactive</Badge>}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Priority: {p.priority === "*" ? "any" : p.priority} · Category:{" "}
                      {p.category === "*" ? "any" : p.category} · First response:{" "}
                      {formatMinutes(p.firstResponseMinutes)} · Resolution: {formatMinutes(p.resolutionMinutes)}
                      {p.escalateToTeamIdName ? ` · Escalate to team: ${p.escalateToTeamIdName}` : ""}
                      {p.escalateToUserIdName ? ` · Escalate to: ${p.escalateToUserIdName}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => onEdit(p)}>
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Delete ${p.name}`}
                      onClick={() => deletePolicy.mutate(p.id)}
                      disabled={deletePolicy.isPending}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{editing !== null ? "Edit SLA policy" : "Add SLA policy"}</CardTitle>
          <CardDescription>
            Times are in minutes on the 24/7 clock (60 = 1 hour, 1440 = 1 day). A ticket is "at risk"
            within 60 minutes of its deadline.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="sla-name">Name</Label>
              <Input
                id="sla-name"
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder="Urgent bug fix"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="sla-desc">Description</Label>
              <Input
                id="sla-desc"
                value={draft.description}
                onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                placeholder="Optional"
              />
            </div>
            <div className="space-y-2">
              <Label>Priority</Label>
              <Select
                value={draft.priority}
                onValueChange={(v) => setDraft((d) => ({ ...d, priority: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="*">Any priority</SelectItem>
                  {TICKET_PRIORITIES.map((pr) => (
                    <SelectItem key={pr} value={pr}>
                      {pr}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Category</Label>
              <Select
                value={draft.category}
                onValueChange={(v) => setDraft((d) => ({ ...d, category: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="*">Any category</SelectItem>
                  {TICKET_CATEGORIES.map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="sla-fr">First response (minutes)</Label>
              <Input
                id="sla-fr"
                type="number"
                min={1}
                value={draft.firstResponseMinutes}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, firstResponseMinutes: Number(e.target.value) }))
                }
              />
              <p className="text-xs text-muted-foreground">{formatMinutes(draft.firstResponseMinutes)}</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="sla-res">Resolution (minutes)</Label>
              <Input
                id="sla-res"
                type="number"
                min={1}
                value={draft.resolutionMinutes}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, resolutionMinutes: Number(e.target.value) }))
                }
              />
              <p className="text-xs text-muted-foreground">{formatMinutes(draft.resolutionMinutes)}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-6">
            <div className="flex items-center gap-2">
              <Switch
                id="sla-active"
                checked={draft.isActive}
                onCheckedChange={(v) => setDraft((d) => ({ ...d, isActive: v }))}
              />
              <Label htmlFor="sla-active">Active</Label>
            </div>
            <div className="flex items-center gap-2">
              <Switch
                id="sla-default"
                checked={draft.isDefault}
                onCheckedChange={(v) => setDraft((d) => ({ ...d, isDefault: v }))}
              />
              <Label htmlFor="sla-default">Default policy</Label>
            </div>
          </div>
        </CardContent>
        <CardFooter className="flex justify-end gap-2">
          {editing !== null && (
            <Button
              variant="ghost"
              onClick={() => {
                setEditing(null);
                setDraft(EMPTY_DRAFT);
              }}
            >
              Cancel
            </Button>
          )}
          <Button onClick={() => savePolicy.mutate()} disabled={!canSave || savePolicy.isPending}>
            <Plus className="mr-2 h-4 w-4" />
            {editing !== null ? "Save changes" : "Create policy"}
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
};

export default SlaTab;
