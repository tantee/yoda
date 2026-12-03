CREATE TABLE "infra_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"agent_task_id" uuid,
	"environment" text NOT NULL,
	"level" text,
	"state" text NOT NULL,
	"reason" text,
	"goal" text NOT NULL,
	"origin" text DEFAULT 'person' NOT NULL,
	"requested_by" uuid,
	"asset_ids" uuid[] NOT NULL,
	"repo_id" uuid,
	"plan" jsonb,
	"plan_hash" text,
	"planned_at" timestamp with time zone,
	"merge_request" jsonb,
	"approvals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"step" text,
	"step_runner_id" uuid,
	"step_claimed_at" timestamp with time zone,
	"before" jsonb,
	"apply_result" jsonb,
	"applied_at" timestamp with time zone,
	"verify_result" jsonb,
	"rollback_result" jsonb,
	"rollback_of" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_changes_state_check" CHECK ("infra_changes"."state" in ('planning', 'dry_run', 'awaiting_approval', 'approved', 'applying', 'verifying', 'done', 'failed', 'rolled_back', 'rejected', 'expired', 'cancelled', 'recorded')),
	CONSTRAINT "infra_changes_level_check" CHECK ("infra_changes"."level" is null or "infra_changes"."level" in ('code', 'panel')),
	CONSTRAINT "infra_changes_step_check" CHECK ("infra_changes"."step" is null or "infra_changes"."step" in ('dry_run', 'apply', 'verify', 'rollback')),
	CONSTRAINT "infra_changes_origin_check" CHECK ("infra_changes"."origin" in ('person', 'auto', 'rollback', 'emergency')),
	CONSTRAINT "infra_changes_environment_check" CHECK ("infra_changes"."environment" in ('prod', 'test', 'preview', 'dev', 'shared')),
	CONSTRAINT "infra_changes_assets_check" CHECK (cardinality("infra_changes"."asset_ids") between 1 and 20),
	CONSTRAINT "infra_changes_test_like_check" CHECK ("infra_changes"."origin" = 'emergency' or "infra_changes"."environment" in ('test', 'preview', 'dev'))
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_preset_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_write_branch_check";--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT "runners_capabilities_check";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "infra_policy" jsonb DEFAULT '{"levels":{"dev":"panel","preview":"panel","test":"panel","prod":"code"},"autoApprove":[]}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_requested_by_people_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_step_runner_id_runners_id_fk" FOREIGN KEY ("step_runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_rollback_of_infra_changes_id_fk" FOREIGN KEY ("rollback_of") REFERENCES "public"."infra_changes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "infra_changes_agent_task_idx" ON "infra_changes" USING btree ("agent_task_id") WHERE "infra_changes"."agent_task_id" is not null;--> statement-breakpoint
CREATE INDEX "infra_changes_project_idx" ON "infra_changes" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "infra_changes_assets_idx" ON "infra_changes" USING gin ("asset_ids");--> statement-breakpoint
CREATE INDEX "infra_changes_step_idx" ON "infra_changes" USING btree ("step") WHERE "infra_changes"."step" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "infra_changes_live_idx" ON "infra_changes" USING btree ("project_id","environment") WHERE "infra_changes"."state" in ('planning', 'dry_run', 'awaiting_approval', 'approved', 'applying', 'verifying');--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom', 'refresh', 'agenda', 'minutes', 'deck', 'report', 'translate', 'review', 'analysis', 'tests', 'research', 'infra-change'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_write_branch_check" CHECK ("agent_tasks"."write_branch" is null or "agent_tasks"."write_branch" ~ '^yoda/(agent|infra)-[0-9a-f]{8}-[a-z0-9-]{1,60}$');--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_capabilities_check" CHECK (cardinality("runners"."capabilities") > 0 and "runners"."capabilities" <@ array['analyze-repo', 'code-change', 'run-tests', 'agent', 'agent-write', 'infra', 'infra-apply']::text[]);--> statement-breakpoint
-- Infra changes are the hospital's change record (infra assets §6.9): rows are never deleted.
CREATE FUNCTION infra_changes_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'infra_changes rows are never deleted';
END;
$$;--> statement-breakpoint
CREATE TRIGGER infra_changes_keep BEFORE DELETE ON "infra_changes" FOR EACH ROW EXECUTE FUNCTION infra_changes_keep();
