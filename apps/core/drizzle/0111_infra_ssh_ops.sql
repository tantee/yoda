CREATE TABLE "server_plan_approvals" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"plan_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"plan_hash" text NOT NULL,
	"dry_run_hash" text,
	"roles" text[] DEFAULT '{}'::text[] NOT NULL,
	"blast_radius_ack" boolean DEFAULT false NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_plan_approvals_decision_check" CHECK ("server_plan_approvals"."decision" in ('confirm', 'approve', 'reject'))
);
--> statement-breakpoint
CREATE TABLE "server_plans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"site_id" uuid NOT NULL,
	"requested_by" uuid,
	"conversation_id" uuid,
	"status" text DEFAULT 'checking' NOT NULL,
	"plan" jsonb NOT NULL,
	"plan_hash" text NOT NULL,
	"risk" text NOT NULL,
	"asset_ids" uuid[] NOT NULL,
	"dry_run_job_id" uuid,
	"dry_run" jsonb,
	"dry_run_hash" text,
	"dry_run_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_plans_status_check" CHECK ("server_plans"."status" in ('checking', 'check_failed', 'awaiting_approval', 'approved', 'rejected', 'expired', 'running', 'finished', 'cancelled')),
	CONSTRAINT "server_plans_risk_check" CHECK ("server_plans"."risk" in ('read', 'low', 'medium', 'high'))
);
--> statement-breakpoint
CREATE TABLE "server_run_hosts" (
	"run_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"batch" integer NOT NULL,
	"canary" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"outcome" text,
	"error" text,
	"current_step" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "server_run_hosts_run_id_asset_id_pk" PRIMARY KEY("run_id","asset_id"),
	CONSTRAINT "server_run_hosts_status_check" CHECK ("server_run_hosts"."status" in ('waiting', 'running', 'ok', 'failed', 'stopped', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "server_run_steps" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"plan_id" uuid NOT NULL,
	"run_id" uuid,
	"job_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"step_id" text NOT NULL,
	"kind" text NOT NULL,
	"phase" text NOT NULL,
	"status" text NOT NULL,
	"exit_code" integer,
	"changed" boolean,
	"command" text DEFAULT '' NOT NULL,
	"output" text DEFAULT '' NOT NULL,
	"diff" text,
	"note" text,
	"expect" text,
	"redacted_at" timestamp with time zone,
	"redacted_by" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_run_steps_phase_check" CHECK ("server_run_steps"."phase" in ('check', 'run', 'verify', 'rollback')),
	CONSTRAINT "server_run_steps_status_check" CHECK ("server_run_steps"."status" in ('ok', 'changed', 'failed', 'skipped', 'not_checked'))
);
--> statement-breakpoint
CREATE TABLE "server_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"started_by" uuid,
	"batch_index" integer DEFAULT 0 NOT NULL,
	"batch_count" integer NOT NULL,
	"job_id" uuid,
	"summary" text,
	"summary_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "server_runs_status_check" CHECK ("server_runs"."status" in ('queued', 'running', 'pausing', 'paused', 'stopping', 'stopped', 'done', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "infra_ssh_jobs" DROP CONSTRAINT "infra_ssh_jobs_kind_check";--> statement-breakpoint
ALTER TABLE "infra_ssh_jobs" ADD COLUMN "heartbeat_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "server_plan_approvals" ADD CONSTRAINT "server_plan_approvals_plan_id_server_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."server_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_plans" ADD CONSTRAINT "server_plans_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_plans" ADD CONSTRAINT "server_plans_requested_by_people_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_plans" ADD CONSTRAINT "server_plans_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_plans" ADD CONSTRAINT "server_plans_dry_run_job_id_infra_ssh_jobs_id_fk" FOREIGN KEY ("dry_run_job_id") REFERENCES "public"."infra_ssh_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_run_hosts" ADD CONSTRAINT "server_run_hosts_run_id_server_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."server_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_run_steps" ADD CONSTRAINT "server_run_steps_plan_id_server_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."server_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_runs" ADD CONSTRAINT "server_runs_plan_id_server_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."server_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_runs" ADD CONSTRAINT "server_runs_started_by_people_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_runs" ADD CONSTRAINT "server_runs_job_id_infra_ssh_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."infra_ssh_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "server_plan_approvals_plan_idx" ON "server_plan_approvals" USING btree ("plan_id","created_at");--> statement-breakpoint
CREATE INDEX "server_plans_assets_idx" ON "server_plans" USING gin ("asset_ids");--> statement-breakpoint
CREATE INDEX "server_plans_requested_idx" ON "server_plans" USING btree ("requested_by","created_at");--> statement-breakpoint
CREATE INDEX "server_run_hosts_asset_idx" ON "server_run_hosts" USING btree ("asset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "server_run_steps_once_idx" ON "server_run_steps" USING btree ("job_id","asset_id","step_id","phase");--> statement-breakpoint
CREATE INDEX "server_run_steps_plan_idx" ON "server_run_steps" USING btree ("plan_id","asset_id","id");--> statement-breakpoint
CREATE INDEX "server_run_steps_run_idx" ON "server_run_steps" USING btree ("run_id","asset_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "server_runs_plan_idx" ON "server_runs" USING btree ("plan_id");--> statement-breakpoint
ALTER TABLE "infra_ssh_jobs" ADD CONSTRAINT "infra_ssh_jobs_kind_check" CHECK ("infra_ssh_jobs"."kind" in ('generate_key', 'scan_host_key', 'facts', 'reseal', 'test_login', 'ops_check', 'ops_run'));--> statement-breakpoint
-- Approvals are append-only: no UPDATE, DELETE or TRUNCATE (the test helpers and `seed-demo --reset` disable the
-- triggers as the owner, for one transaction: NO_TRUNCATE).
CREATE FUNCTION server_ops_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;--> statement-breakpoint
CREATE TRIGGER server_plan_approvals_no_change BEFORE UPDATE OR DELETE ON "server_plan_approvals"
  FOR EACH ROW EXECUTE FUNCTION server_ops_append_only();--> statement-breakpoint
CREATE TRIGGER server_plan_approvals_no_truncate BEFORE TRUNCATE ON "server_plan_approvals"
  FOR EACH STATEMENT EXECUTE FUNCTION server_ops_append_only();--> statement-breakpoint
-- The per-host log is append-only too, with one exception (security review of #210, B3): a vault manager or admin
-- may redact a row once, clearing its output, diff and note and recording who and when; nothing else may change.
CREATE FUNCTION server_run_steps_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  kept text[] := ARRAY['output', 'diff', 'note', 'redacted_at', 'redacted_by'];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.redacted_at IS NULL AND NEW.redacted_at IS NOT NULL AND NEW.redacted_by IS NOT NULL
     AND NEW.output = '' AND NEW.diff IS NULL AND NEW.note IS NULL
     AND (to_jsonb(NEW) - kept) = (to_jsonb(OLD) - kept) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;--> statement-breakpoint
CREATE TRIGGER server_run_steps_no_change BEFORE UPDATE OR DELETE ON "server_run_steps"
  FOR EACH ROW EXECUTE FUNCTION server_run_steps_guard();--> statement-breakpoint
CREATE TRIGGER server_run_steps_no_truncate BEFORE TRUNCATE ON "server_run_steps"
  FOR EACH STATEMENT EXECUTE FUNCTION server_ops_append_only();--> statement-breakpoint
-- Plans and runs are never deleted (their rows change state only).
CREATE FUNCTION server_ops_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are never deleted', TG_TABLE_NAME;
END;
$$;--> statement-breakpoint
CREATE TRIGGER server_plans_no_delete BEFORE DELETE ON "server_plans"
  FOR EACH ROW EXECUTE FUNCTION server_ops_no_delete();--> statement-breakpoint
CREATE TRIGGER server_runs_no_delete BEFORE DELETE ON "server_runs"
  FOR EACH ROW EXECUTE FUNCTION server_ops_no_delete();--> statement-breakpoint
-- What was approved never changes in place (security review of #210, L7): the plan, its hash, who asked, its site
-- and hosts, and the dry-run hash and validity once set. (A person or site removed later may still null their reference.)
CREATE FUNCTION server_plans_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.plan IS DISTINCT FROM OLD.plan OR NEW.plan_hash IS DISTINCT FROM OLD.plan_hash
     OR NEW.asset_ids IS DISTINCT FROM OLD.asset_ids
     OR (NEW.requested_by IS DISTINCT FROM OLD.requested_by AND NEW.requested_by IS NOT NULL)
     OR (NEW.site_id IS DISTINCT FROM OLD.site_id AND NEW.site_id IS NOT NULL)
     OR (OLD.dry_run_hash IS NOT NULL AND NEW.dry_run_hash IS DISTINCT FROM OLD.dry_run_hash)
     OR (OLD.expires_at IS NOT NULL AND NEW.expires_at IS DISTINCT FROM OLD.expires_at) THEN
    RAISE EXCEPTION 'a server plan does not change once proposed';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER server_plans_fixed BEFORE UPDATE ON "server_plans"
  FOR EACH ROW EXECUTE FUNCTION server_plans_fixed();
