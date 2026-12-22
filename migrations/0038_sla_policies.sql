-- 0038 SLA policies and per-ticket SLA clocks.
-- Adds sla_policies (which tickets are covered, how long first response and resolution may take,
-- who is told on escalation) and the SLA columns on tasks that hold one ticket's clocks.
-- Idempotent: safe to run on every deploy (db:migrate-sql runs before drizzle-kit push). An absent
-- table is left to push with a NOTICE so this file can never abort a deploy.
DO $$
BEGIN
  IF to_regclass('users') IS NULL OR to_regclass('tasks') IS NULL THEN
    RAISE NOTICE '0038: users or tasks is absent (drizzle-kit push creates them); skipping SLA policies';
  ELSE
    CREATE TABLE IF NOT EXISTS sla_policies (
      id serial PRIMARY KEY,
      name varchar(120) NOT NULL,
      description text,
      priority varchar(20) NOT NULL DEFAULT '*',
      category varchar(50) NOT NULL DEFAULT '*',
      first_response_minutes integer NOT NULL,
      resolution_minutes integer NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      is_default boolean NOT NULL DEFAULT false,
      escalate_to_user_id varchar CONSTRAINT sla_policies_escalate_to_user_id_users_id_fk REFERENCES users(id),
      escalate_to_team_id integer CONSTRAINT sla_policies_escalate_to_team_id_teams_id_fk REFERENCES teams(id),
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS sla_policies_priority_category_idx ON sla_policies (priority, category);

    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sla_policy_id integer CONSTRAINT tasks_sla_policy_id_sla_policies_id_fk REFERENCES sla_policies(id);
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sla_first_response_due_at timestamp;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sla_resolution_due_at timestamp;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sla_first_response_at timestamp;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sla_breached_at timestamp;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sla_escalated_at timestamp;
  END IF;
END
$$;
