# Demo: SLA Policies & Escalation

Two ways to show it: the **app UI** (what a support manager uses) and **Mastra Studio**
(the agent + tools view). Both read the same service (`server/services/sla/slaService.ts`),
so the numbers match.

> Honest note: the SLA feature is a backend ticket feature, not a Mastra screen of its own.
> In Studio you show it through the two MCP read tools `get_ticket_sla` and `get_sla_summary`
> (Tools page and the staff chat). Everything else is regular TicketFlow UI.

## 0. One-time setup

1. Apply the migration to the database the demo uses:

   ```bash
   npm run db:migrate-sql && npm run db:push
   ```

2. Start the app (`npm run dev`) and, for Studio:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.studio.yml up -d agents-studio
   ```

   Studio: `http://localhost:4111`. The sweep runs every 5 minutes; `SLA_SWEEP_DISABLED=1`
   turns it off for a demo machine.

3. Seed a little data (a customer ticket, an agent, a team) — the normal demo seed
   (`SEED_DEMO_DATA=true`) is enough.

## 1. App UI walkthrough (5 minutes)

| Step | Where | What to show |
|---|---|---|
| 1 | Admin → Company Console → **SLA** tab | Create a policy: name `Urgent bug fix`, priority `urgent`, category `any`, first response `30` min, resolution `240` min, **Default** on. |
| 2 | Tickets → create a ticket with priority **urgent** | Ticket is created; the header now shows the **SLA badge** (at risk, because 30 min is inside the 60-min warning window). |
| 3 | Open the ticket | Badge reads `SLA at risk · … left`. The ticket's `GET /api/tasks/:id/sla` shows `state: "at_risk"`. |
| 4 | Add a comment as **staff** | The first-response clock stops (`firstResponseAt` is set). The badge stays but the minutes-left switches to the resolution clock. |
| 5 | Force a breach for the demo | In the DB: `UPDATE tasks SET sla_resolution_due_at = now() - interval '10 minutes' WHERE id = <id>;` then restart the app (or wait ≤ 5 min for the sweep). |
| 6 | Watch the escalation | The ticket gets `sla_breached_at`, a history entry **SLA breached (Urgent bug fix)**, an in-app notification for the policy's team/user, and (if the policy named a team) is reassigned to that team. |
| 7 | Dashboard | The **SLA open** card shows `1 breached · … at risk · … on track`; `GET /api/sla/summary` returns the breached list. |

Key screens / endpoints:
- `GET /api/admin/sla-policies` (admin) — policy list
- `GET /api/tasks/:id/sla` — one ticket's SLA state
- `GET /api/sla/summary` — staff queue view (breached / at-risk lists)
- `POST /api/admin/sla-policies` — create a policy

## 2. Mastra Studio walkthrough (5 minutes)

1. Open `http://localhost:4111` → **Tools** (or the agent's Tools tab).
   Find `get_ticket_sla` and `get_sla_summary` — both marked read-only.
2. Open the **Ticket Assistant** chat and ask, using a ticket number from step 1:

   > "What is the SLA state of TKT-2026-0001?"

   The agent calls `get_ticket_sla` and answers with the policy name, state and due dates.
3. Ask for the queue view:

   > "Show me the SLA summary for the tickets I can see."

   The agent calls `get_sla_summary` and lists breached / at-risk tickets.
   A customer account asking the same gets the tool refused (`FORBIDDEN`, staff only).
4. Open **Traces** — the run shows the tool calls and the returned JSON, so you can point at
   exactly which fields the answer rests on (no invented numbers).

CLI alternative (no Studio needed):

```bash
curl -s http://localhost:5000/api/sla/summary -b "connect.sid=<staff session cookie>"
curl -s http://localhost:5000/api/tasks/1/sla -b "connect.sid=<staff session cookie>"
```

## 3. Talking points

- SLA clocks are deterministic and idempotent: the sweep can run as often as you like and
  never escalates the same ticket twice.
- Escalation is a normal ticket update: it leaves history, realtime, webhooks and
  knowledge-base learning exactly as a person's change does.
- Every read is scoped by the app's one visibility rule (`ticketVisibilityWhere`): a manager
  or agent sees only the SLA numbers of tickets they can already open; a customer cannot
  call the summary at all.
- Policy selection is explicit: the most specific active policy wins (priority+category,
  then priority, then category, then any); a default policy breaks a tie.
