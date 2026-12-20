CREATE TABLE "cross_dependencies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"waiting_project_id" uuid NOT NULL,
	"waiting_work_item_id" uuid NOT NULL,
	"waiting_phase_id" uuid,
	"phase_scoped" boolean DEFAULT false NOT NULL,
	"provider_project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"condition" text NOT NULL,
	"version_range" text,
	"needed_by" date,
	"state" text DEFAULT 'waiting' NOT NULL,
	"blocked_reason" text,
	"available_in" text,
	"met_release_id" uuid,
	"met_at" timestamp with time zone,
	"met_by" uuid,
	"met_reason" text,
	"late_notified_at" timestamp with time zone,
	"plan_late_for" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cross_dependencies_condition_check" CHECK ("cross_dependencies"."condition" in ('released', 'merged', 'deployed', 'done')),
	CONSTRAINT "cross_dependencies_state_check" CHECK ("cross_dependencies"."state" in ('waiting', 'met', 'blocked', 'dropped')),
	CONSTRAINT "cross_dependencies_two_projects_check" CHECK ("cross_dependencies"."waiting_project_id" <> "cross_dependencies"."provider_project_id")
);
--> statement-breakpoint
ALTER TABLE "coordinator_log" DROP CONSTRAINT "coordinator_log_code_check";--> statement-breakpoint
ALTER TABLE "proposals" DROP CONSTRAINT "proposals_kind_check";--> statement-breakpoint
ALTER TABLE "requests" DROP CONSTRAINT "requests_source_check";--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "cross_project" jsonb;--> statement-breakpoint
ALTER TABLE "cross_dependencies" ADD CONSTRAINT "cross_dependencies_waiting_project_id_projects_id_fk" FOREIGN KEY ("waiting_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_dependencies" ADD CONSTRAINT "cross_dependencies_waiting_work_item_id_work_items_id_fk" FOREIGN KEY ("waiting_work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_dependencies" ADD CONSTRAINT "cross_dependencies_waiting_phase_id_work_item_phases_id_fk" FOREIGN KEY ("waiting_phase_id") REFERENCES "public"."work_item_phases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_dependencies" ADD CONSTRAINT "cross_dependencies_provider_project_id_projects_id_fk" FOREIGN KEY ("provider_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_dependencies" ADD CONSTRAINT "cross_dependencies_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_dependencies" ADD CONSTRAINT "cross_dependencies_met_release_id_releases_id_fk" FOREIGN KEY ("met_release_id") REFERENCES "public"."releases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_dependencies" ADD CONSTRAINT "cross_dependencies_met_by_people_id_fk" FOREIGN KEY ("met_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cross_dependencies" ADD CONSTRAINT "cross_dependencies_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cross_dependencies_request_idx" ON "cross_dependencies" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "cross_dependencies_waiting_idx" ON "cross_dependencies" USING btree ("waiting_work_item_id");--> statement-breakpoint
CREATE INDEX "cross_dependencies_provider_open_idx" ON "cross_dependencies" USING btree ("provider_project_id") WHERE "cross_dependencies"."state" in ('waiting', 'blocked');--> statement-breakpoint
CREATE INDEX "cross_dependencies_phase_open_idx" ON "cross_dependencies" USING btree ("waiting_phase_id") WHERE "cross_dependencies"."state" in ('waiting', 'blocked');--> statement-breakpoint
CREATE INDEX "requests_from_project_idx" ON "requests" USING btree (("source_ref"->>'fromProjectId')) WHERE "requests"."source" = 'project';--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_code_check" CHECK ("coordinator_log"."code" in ('signal_raised', 'signal_cleared', 'phase_state', 'phase_progress', 'watch_started', 'notified', 'digest_sent', 'paused', 'resumed', 'acted', 'asked', 'answered', 'reminded', 'escalated', 'forwarded', 'withdrawn', 'phase_hold', 'phase_resume', 'phase_resume_waiting', 'skipped', 'review_started', 'review_done', 'review_skipped', 'review_limit', 'review_gate', 'replan', 'merge_order', 'release_plan'));--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_kind_check" CHECK ("proposals"."kind" in ('step_advance', 'create_work_item', 'priority_change', 'raise_discussion', 'record_decision', 'create_project', 'switch_workflow', 'adapt_steps', 'xp_request'));--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_source_check" CHECK ("requests"."source" in ('chat', 'line', 'telegram', 'bot', 'tester', 'discussion', 'meeting', 'agent', 'gitlab', 'manual', 'migrated', 'project'));