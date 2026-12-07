-- 0037 real-time duplicate detection: tasks.parent_ticket_id and tasks.duplicate_of.
-- When a customer raises the same problem twice (the UI, then the chat or email), the duplicate
-- detector links the newer ticket to the one that tracks it: parent_ticket_id is the real ticket row
-- it points at (same creator only, checked in server/services/tickets/duplicateDetector.ts), and
-- duplicate_of is that ticket's number for the UI and for a person reading the row.
--
-- Idempotent and safe on every database a deploy touches: each column is added only if absent, and an
-- absent tasks table is skipped with a NOTICE (drizzle-kit push then creates it).
DO $$
BEGIN
  IF to_regclass('tasks') IS NULL THEN
    RAISE NOTICE '0037: tasks is absent (drizzle-kit push creates it); skipping duplicate columns';
  ELSE
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS parent_ticket_id integer;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS duplicate_of varchar(20);
    CREATE INDEX IF NOT EXISTS tasks_parent_ticket_id_idx ON tasks (parent_ticket_id);
    CREATE INDEX IF NOT EXISTS tasks_created_by_status_idx ON tasks (created_by, status);
  END IF;
END
$$;
