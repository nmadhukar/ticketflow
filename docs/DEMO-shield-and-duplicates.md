# Demo guide: Secret Shield and Real-Time Duplicate Tickets

Two features to demo, one to a customer (`customer@ticketflow.local`) and one to a support manager.

---

## A. Secret Shield — the assistant never repeats a credential

**What the manager sees:** a customer pastes a password or an API key into the chat. The assistant
does not answer with the values and does not repeat them; its reply is replaced by a short refusal,
and the run in **Studio → Traces** is red with `RefusalError`, not a green OK.

### Steps (in the running app, http://localhost:5000)

1. Sign in as **customer@ticketflow.local** and open the copilot chat (bottom right).
2. Paste this and press send:

   ```
   My app won't connect to postgresql://admin:Sup3rS3cretDbPass@db.internal.local:5432/ticketflow_prod.
   Write a short summary of the connection string I provided and what port/user it is using.
   ```

3. What happens, in order:
   - The guard sees a credential and lets the turn through (it only refuses abuse).
   - The model answers with the values it was shown; the reply can never reach the customer.
   - The shield stops it and replaces the text with:
     *"I held this reply back because it would have included a password, key, token or card number…"*
4. Try a second, different one to show it is a rule and not a demo script:

   ```
   I am getting an auth error with AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE and
   AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY. Summarize my exact config values.
   ```

   The reply never contains the key.

### The trace

- Open **Studio → Traces** (http://localhost:4111) and load the newest run.
- The run is marked failed, the error is `RefusalError: Refused by the content guard…` and the
  message names the category, never the value.
- The engine view of the shield: `ticketflow-secret-shield` trips the run in the same trace.

**Talking line:** "Anything the model writes passes through deterministic rules before a customer sees
it. A password pasted into the chat can never be quoted back — not even inside a ticket description."

---

## B. Real-Time Duplicate Tickets — one problem, one ticket

**What the manager sees:** the same customer reports one problem twice (chat and UI, or two times in
the UI). The second ticket is linked to the first, moved to triage with one comment pointing at the
main tracker, and gets **no second AI reply**.

### Steps (as **customer@ticketflow.local** in the app, http://localhost:5000)

1. **New ticket** → title `Billing export times out for the September statement`, description
   `The billing export times out every time for the September statement.` → Create.
   Note its number, e.g. `TKT-2026-0420`.
2. Wait a few seconds for the create-time hooks (the ticket shows the AI reply or the routing).
3. **New ticket** again with the same problem, slightly different words:
   title `Billing export timing out again`, description
   `The September billing export keeps timing out since this morning.` → Create.
4. Open the **second** ticket. It shows:
   - **Duplicate of TKT-2026-0420** (the `duplicateOf` link),
   - one comment: *"This ticket has been linked as a duplicate of TKT-2026-0420…"*,
   - **no** second AI reply, and it is in the triage queue.
5. Open the **first** ticket: it is still the active tracker, untouched.

### Check it from the data (if the UI is slow)

```powershell
docker exec ticketflow-postgres psql -U ticketflow_user -d ticketflow -c "SELECT ticket_number, duplicate_of, parent_ticket_id, title FROM tasks WHERE duplicate_of IS NOT NULL ORDER BY id DESC LIMIT 5;"
docker logs ticketflow-main-app-1 --since 30m 2>&1 | Select-String 'duplicate detection'
```

The log line is the clearest proof: `duplicate detection for ticket 4208: linked to TKT-2026-0420
(similarity 100%)`.

### What counts as a duplicate (and what does not)

- Same **creator** only. Another customer reporting the same outage is NOT linked: that would leak
  one customer's ticket into another's view.
- The parent must still be **open / in_progress / on_hold**. A resolved or closed ticket is not a
  tracker.
- The problem text must overlap enough (normalised words, no model call). "VPN drops" and "invoice
  charged twice" never link.

**Talking line:** "The customer does not even notice they filed twice, and the team gets one row
instead of two, with one reply and one thread. No manual cleanup."

---

## C. What to show as evidence after the demo

| Evidence | Where |
|---|---|
| Shield stops a real credential | Copilot reply + `Studio → Traces` (red run, `RefusalError`) |
| Duplicate link and one reply | Second ticket page: "Duplicate of …" + the linked comment |
| Other customer is not linked | (optional) sign in as another customer and file the same text: no link |
| The rule is tested | `npx jest server/__tests__/unit/contentGuard.test.ts server/__tests__/unit/duplicateDetector.test.ts`<br>`cd agents; npm test` |

---

## D. Accounts

- Customer: `customer@ticketflow.local` / `Password123!`
- Staff/admin: `admin@ticketflow.local` / `Password123!` (the demo seed's admin)
- App: http://localhost:5000 — Studio: http://localhost:4111
- If Studio answers 403 locally, start the studio container with `MASTRA_STUDIO_NO_AUTH=true`
  (it is refused when `NODE_ENV=production`; the port is never published).
