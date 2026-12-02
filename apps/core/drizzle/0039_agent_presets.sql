CREATE TABLE "agent_presets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"key" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"title" jsonb NOT NULL,
	"description" jsonb NOT NULL,
	"goal_template" text DEFAULT '' NOT NULL,
	"instructions" text NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"outputs" text[] NOT NULL,
	"repos" boolean DEFAULT true NOT NULL,
	"exec" boolean DEFAULT false NOT NULL,
	"web" boolean DEFAULT true NOT NULL,
	"timeout_minutes" integer NOT NULL,
	"max_cost_usd" numeric(8, 2) NOT NULL,
	"startable_by" text[] NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_presets_outputs_check" CHECK ("agent_presets"."outputs" <@ array['report', 'patch']::text[] and 'report' = any("agent_presets"."outputs")),
	CONSTRAINT "agent_presets_starters_check" CHECK ("agent_presets"."startable_by" <@ array['staff', 'PM', 'DEV', 'secretary', 'workflow']::text[]),
	CONSTRAINT "agent_presets_timeout_check" CHECK ("agent_presets"."timeout_minutes" between 5 and 120)
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_state_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "preset_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "preset_version" integer;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "preset_title" jsonb;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "instructions" text;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "origin" text DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "route" text DEFAULT 'runner' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "why" text;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "auto_started" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "agent_exec" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_presets" ADD CONSTRAINT "agent_presets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_presets" ADD CONSTRAINT "agent_presets_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_presets" ADD CONSTRAINT "agent_presets_updated_by_people_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_presets_live_key" ON "agent_presets" USING btree (coalesce("project_id", '00000000-0000-0000-0000-000000000000'::uuid),"key") WHERE "agent_presets"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "agent_presets_project_idx" ON "agent_presets" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_id_agent_presets_id_fk" FOREIGN KEY ("preset_id") REFERENCES "public"."agent_presets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_tasks_conversation_idx" ON "agent_tasks" USING btree ("conversation_id") WHERE "agent_tasks"."conversation_id" is not null;--> statement-breakpoint
CREATE INDEX "agent_tasks_task_idx" ON "agent_tasks" USING btree ("task_id") WHERE "agent_tasks"."task_id" is not null;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_origin_check" CHECK ("agent_tasks"."origin" in ('person', 'secretary', 'workflow', 'schedule'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_route_check" CHECK ("agent_tasks"."route" in ('runner', 'gateway'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_state_check" CHECK ("agent_tasks"."state" in ('proposed', 'queued', 'running', 'submitted', 'accepted', 'discarded', 'cancelled', 'failed', 'expired', 'declined'));--> statement-breakpoint
UPDATE "agent_tasks" SET "origin" = 'schedule' WHERE "preset_key" = 'refresh';