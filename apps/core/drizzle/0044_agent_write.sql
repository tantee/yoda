ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_state_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_preset_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_outputs_check";--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT "runners_capabilities_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "write_repo_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "write_branch" text;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "write_approved_by" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "write_approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "merge_request" jsonb;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "agent_write_repo_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_write_repo_id_project_repos_id_fk" FOREIGN KEY ("write_repo_id") REFERENCES "public"."project_repos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_write_approved_by_people_id_fk" FOREIGN KEY ("write_approved_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_write_branch_check" CHECK ("agent_tasks"."write_branch" is null or "agent_tasks"."write_branch" ~ '^yoda/agent-[0-9a-f]{8}-[a-z0-9-]{1,60}$');--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_state_check" CHECK ("agent_tasks"."state" in ('proposed', 'approval', 'queued', 'running', 'submitted', 'accepted', 'discarded', 'cancelled', 'failed', 'expired', 'declined'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom', 'refresh', 'agenda', 'minutes', 'deck', 'report', 'translate', 'review', 'analysis', 'tests', 'research'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_outputs_check" CHECK ("agent_tasks"."outputs" <@ array['report', 'patch', 'knowledge', 'artifact', 'merge_request']::text[]);--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_capabilities_check" CHECK (cardinality("runners"."capabilities") > 0 and "runners"."capabilities" <@ array['analyze-repo', 'code-change', 'run-tests', 'agent', 'agent-write']::text[]);