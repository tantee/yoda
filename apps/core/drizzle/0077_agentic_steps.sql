CREATE TABLE "ai_step_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"project_id" uuid,
	"task_id" uuid,
	"discussion_id" uuid,
	"state" text DEFAULT 'running' NOT NULL,
	"fallback" text,
	"plan" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reasoning" text,
	"question" jsonb,
	"check" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"unfinished" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"stats" jsonb DEFAULT '{"steps":0,"toolCalls":0,"rounds":0,"inputTokens":0,"outputTokens":0,"ms":0,"model":null,"stop":null}'::jsonb NOT NULL,
	"runner_task_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"waiting_for" uuid,
	"saved" jsonb,
	"trimmed" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_step_runs_kind_check" CHECK ("ai_step_runs"."kind" in ('draft', 'brief')),
	CONSTRAINT "ai_step_runs_state_check" CHECK ("ai_step_runs"."state" in ('running', 'waiting_runner', 'done', 'failed', 'fell_back', 'cancelled')),
	CONSTRAINT "ai_step_runs_fallback_check" CHECK ("ai_step_runs"."fallback" is null or "ai_step_runs"."fallback" in ('switched_off', 'budget_low', 'no_tools', 'provider_quirk', 'loop_failed')),
	CONSTRAINT "ai_step_runs_subject_check" CHECK (("ai_step_runs"."task_id" is not null)::int + ("ai_step_runs"."discussion_id" is not null)::int = 1)
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_origin_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "step_run_id" uuid;--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "step_agent" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "step_agent" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD CONSTRAINT "ai_step_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD CONSTRAINT "ai_step_runs_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD CONSTRAINT "ai_step_runs_discussion_id_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_step_runs_task_idx" ON "ai_step_runs" USING btree ("task_id","started_at");--> statement-breakpoint
CREATE INDEX "ai_step_runs_discussion_idx" ON "ai_step_runs" USING btree ("discussion_id","started_at");--> statement-breakpoint
CREATE INDEX "ai_step_runs_state_idx" ON "ai_step_runs" USING btree ("state");--> statement-breakpoint
CREATE INDEX "ai_step_runs_ended_idx" ON "ai_step_runs" USING btree ("ended_at");--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_step_run_id_ai_step_runs_id_fk" FOREIGN KEY ("step_run_id") REFERENCES "public"."ai_step_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_origin_check" CHECK ("agent_tasks"."origin" in ('person', 'secretary', 'workflow', 'schedule', 'coordinator', 'step'));