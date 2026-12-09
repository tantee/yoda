ALTER TABLE "coordinator_log" DROP CONSTRAINT "coordinator_log_signal_check";--> statement-breakpoint
ALTER TABLE "coordinator_replans" DROP CONSTRAINT "coordinator_replans_trigger_check";--> statement-breakpoint
ALTER TABLE "project_repos" ADD COLUMN "role" text;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "repo_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "scope" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "scope_reason" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "scope_order" integer;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "scope_source" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "scope_by" uuid;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "scope_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "repos_deciding_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD CONSTRAINT "work_item_repos_scope_by_people_id_fk" FOREIGN KEY ("scope_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_signal_check" CHECK ("coordinator_log"."signal" is null or "coordinator_log"."signal" in ('no_progress', 'runner_offline', 'run_held', 'hold_expiring', 'run_expired', 'checks_failed', 'phase_idle', 'budget_warn', 'budget_cap', 'repo_untouched'));--> statement-breakpoint
ALTER TABLE "coordinator_replans" ADD CONSTRAINT "coordinator_replans_trigger_check" CHECK ("coordinator_replans"."trigger" in ('new_scope', 'split', 'send_back', 'repos_changed'));--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD CONSTRAINT "work_item_repos_scope_check" CHECK ("work_item_repos"."scope" is null or "work_item_repos"."scope" in ('change', 'no_change'));--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD CONSTRAINT "work_item_repos_scope_source_check" CHECK ("work_item_repos"."scope_source" is null or "work_item_repos"."scope_source" in ('ai', 'person'));