/**
 * The ledger's one environment switch. Off by default, like the rest of the opt-in features.
 */
export function ledgerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ASSISTANT_LEDGER_ENABLED === 'true';
}

/** How long a ticket's ledger thread is kept after its last activity (days). Matches the staff
 * history sweep (ASSISTANT_HISTORY_RETENTION_DAYS, 30) unless LEDGER_RETENTION_DAYS overrides it. */
export function ledgerRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LEDGER_RETENTION_DAYS?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : 30;
}
