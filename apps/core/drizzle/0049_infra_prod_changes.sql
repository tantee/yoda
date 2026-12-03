CREATE TABLE "infra_gate_tokens" (
	"repo_id" uuid PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"prefix" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "infra_gate_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "infra_prod_readiness" (
	"repo_id" uuid PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"branch" text NOT NULL,
	"ok" boolean NOT NULL,
	"detail" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_by" uuid,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "infra_changes" DROP CONSTRAINT "infra_changes_state_check";--> statement-breakpoint
ALTER TABLE "infra_changes" DROP CONSTRAINT "infra_changes_test_like_check";--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "request_reason" text;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "urgent" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "urgent_reason" text;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "urgent_by" uuid;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "revised_by" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "reviewed_by" uuid;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "review_note" text;--> statement-breakpoint
ALTER TABLE "infra_gate_tokens" ADD CONSTRAINT "infra_gate_tokens_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_gate_tokens" ADD CONSTRAINT "infra_gate_tokens_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_prod_readiness" ADD CONSTRAINT "infra_prod_readiness_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_prod_readiness" ADD CONSTRAINT "infra_prod_readiness_checked_by_people_id_fk" FOREIGN KEY ("checked_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_urgent_by_people_id_fk" FOREIGN KEY ("urgent_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_reviewed_by_people_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- D7 backstop: how many different people (not auto-approvals) approved this plan hash, leaving out the requester and
-- the people who revised the plan; production needs two.
CREATE FUNCTION infra_change_people(approvals jsonb, plan_hash text, requested_by uuid, revised_by uuid[]) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT count(DISTINCT a->>'personId')::integer
  FROM jsonb_array_elements(coalesce(approvals, '[]'::jsonb)) a
  WHERE a->>'personId' IS NOT NULL AND coalesce((a->>'auto')::boolean, false) = false
    AND plan_hash IS NOT NULL AND a->>'planHash' = plan_hash
    AND (requested_by IS NULL OR (a->>'personId')::uuid <> requested_by)
    AND NOT ((a->>'personId')::uuid = ANY (coalesce(revised_by, '{}'::uuid[])))
$$;--> statement-breakpoint
-- D7 backstop the CHECK cannot express: the plan run's runner owner (who ran the plan) does not count either.
CREATE FUNCTION infra_changes_prod_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner uuid;
BEGIN
  IF NEW.environment = 'prod' AND NEW.origin <> 'emergency' AND NEW.state IN ('approved', 'applying', 'verifying', 'done') THEN
    SELECT r.owner_id INTO owner FROM agent_runs ar JOIN runners r ON r.id = ar.runner_id
      WHERE ar.agent_task_id = NEW.agent_task_id ORDER BY ar.started_at DESC LIMIT 1;
    IF infra_change_people(NEW.approvals, NEW.plan_hash, NEW.requested_by,
         CASE WHEN owner IS NULL THEN NEW.revised_by ELSE array_append(NEW.revised_by, owner) END) < 2 THEN
      RAISE EXCEPTION 'a production change needs two approvers other than its requester, revisers and plan-run owner'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'infra_changes_prod_guard';
    END IF;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER infra_changes_prod_guard BEFORE INSERT OR UPDATE ON "infra_changes" FOR EACH ROW EXECUTE FUNCTION infra_changes_prod_guard();--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_prod_approvals_check" CHECK ("infra_changes"."environment" <> 'prod' or "infra_changes"."origin" = 'emergency' or "infra_changes"."state" not in ('approved', 'applying', 'verifying', 'done') or infra_change_people("infra_changes"."approvals", "infra_changes"."plan_hash", "infra_changes"."requested_by", "infra_changes"."revised_by") >= 2);--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_state_check" CHECK ("infra_changes"."state" in ('planning', 'dry_run', 'awaiting_approval', 'approved', 'applying', 'verifying', 'done', 'failed', 'rolled_back', 'rejected', 'expired', 'cancelled', 'recorded', 'merged_unapproved'));--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_test_like_check" CHECK ("infra_changes"."origin" = 'emergency' or "infra_changes"."environment" in ('test', 'preview', 'dev') or ("infra_changes"."environment" = 'prod' and "infra_changes"."level" = 'code' and "infra_changes"."origin" in ('person', 'rollback') and "infra_changes"."step" is null and "infra_changes"."request_reason" is not null));