CREATE TABLE "agent_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid,
	"task_id" uuid,
	"preset_key" text NOT NULL,
	"goal" text NOT NULL,
	"repo_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"outputs" text[] NOT NULL,
	"exec" boolean DEFAULT false NOT NULL,
	"timeout_minutes" integer NOT NULL,
	"max_cost_usd" numeric(8, 2) NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"result" jsonb,
	"reason" text,
	"created_by" uuid NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_tasks_state_check" CHECK ("agent_tasks"."state" in ('queued', 'running', 'submitted', 'accepted', 'discarded', 'cancelled', 'failed', 'expired')),
	CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom')),
	CONSTRAINT "agent_tasks_outputs_check" CHECK ("agent_tasks"."outputs" <@ array['report', 'patch']::text[]),
	CONSTRAINT "agent_tasks_timeout_check" CHECK ("agent_tasks"."timeout_minutes" between 5 and 120)
);
--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT "runners_capabilities_check";--> statement-breakpoint
ALTER TABLE "agent_runs" ALTER COLUMN "task_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "agent_task_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_decided_by_people_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_tasks_work_item_idx" ON "agent_tasks" USING btree ("work_item_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_tasks_queued_idx" ON "agent_tasks" USING btree ("created_at") WHERE "agent_tasks"."state" = 'queued';--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_one_running_agent" ON "agent_runs" USING btree ("agent_task_id") WHERE "agent_runs"."state" = 'running';--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_one_target_check" CHECK (("agent_runs"."task_id" is null) <> ("agent_runs"."agent_task_id" is null));--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_capabilities_check" CHECK (cardinality("runners"."capabilities") > 0 and "runners"."capabilities" <@ array['analyze-repo', 'code-change', 'run-tests', 'agent']::text[]);