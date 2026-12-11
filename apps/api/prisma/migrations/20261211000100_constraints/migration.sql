-- Fencing tokens are globally monotonic (PRD §5 scheduling: lease + heartbeat + fencing token).
CREATE SEQUENCE IF NOT EXISTS hw_fencing_seq START 1;

-- No two writers for the same workspace (AC-03).
CREATE UNIQUE INDEX IF NOT EXISTS lease_one_active_writer_per_workspace
  ON "Lease" ("workspaceId") WHERE status = 'active' AND mode = 'write' AND "workspaceId" IS NOT NULL;

-- At most one active lease per job (at-least-once queue, but never two concurrent executions).
CREATE UNIQUE INDEX IF NOT EXISTS lease_one_active_per_job
  ON "Lease" ("jobId") WHERE status = 'active';

-- At most one non-terminal run per task+role (restart must not duplicate execution, AC-01).
CREATE UNIQUE INDEX IF NOT EXISTS taskrun_one_live_per_task
  ON "TaskRun" ("taskId") WHERE status IN ('leased', 'running');

-- Durable events are announced after commit (NOTIFY is transactional).
CREATE OR REPLACE FUNCTION hw_notify_event() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('hw_events', NEW.sequence::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS hw_event_notify ON "Event";
CREATE TRIGGER hw_event_notify AFTER INSERT ON "Event" FOR EACH ROW EXECUTE FUNCTION hw_notify_event();

-- Wake the scheduler when a job becomes runnable.
CREATE OR REPLACE FUNCTION hw_notify_job() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'queued' THEN
    PERFORM pg_notify('hw_jobs', NEW.id);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS hw_job_notify ON "Job";
CREATE TRIGGER hw_job_notify AFTER INSERT OR UPDATE OF status, "runAfter" ON "Job" FOR EACH ROW EXECUTE FUNCTION hw_notify_job();
