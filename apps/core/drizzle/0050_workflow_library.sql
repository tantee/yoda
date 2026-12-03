CREATE TABLE "workflow_choices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"work_item_id" uuid,
	"source" text NOT NULL,
	"request_type" text,
	"suggested_key" text,
	"confidence" text,
	"reason" jsonb,
	"alternatives" text[] DEFAULT '{}'::text[] NOT NULL,
	"required_tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"chosen_key" text,
	"chosen_by" text,
	"chosen_by_id" uuid,
	"corrected" boolean DEFAULT false NOT NULL,
	"no_ai" boolean DEFAULT true NOT NULL,
	"sensitive" boolean DEFAULT true NOT NULL,
	"held_reason" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_choices_source_check" CHECK ("workflow_choices"."source" in ('intake', 'create', 'propose', 'import', 'switch')),
	CONSTRAINT "workflow_choices_confidence_check" CHECK ("workflow_choices"."confidence" is null or "workflow_choices"."confidence" in ('high', 'medium', 'low')),
	CONSTRAINT "workflow_choices_chosen_by_check" CHECK ("workflow_choices"."chosen_by" is null or "workflow_choices"."chosen_by" in ('auto', 'person'))
);
--> statement-breakpoint
ALTER TABLE "intake_sessions" DROP CONSTRAINT "intake_sessions_type_check";--> statement-breakpoint
ALTER TABLE "project_members" DROP CONSTRAINT "project_members_roles_check";--> statement-breakpoint
ALTER TABLE "proposals" DROP CONSTRAINT "proposals_kind_check";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_role_check";--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "work_item_id" uuid;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD COLUMN "gate_task_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "clinical" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "workflow_settings" jsonb DEFAULT '{"disabled":[],"defaults":{}}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "template_id" uuid;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "request_type" text;--> statement-breakpoint
ALTER TABLE "workflow_choices" ADD CONSTRAINT "workflow_choices_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_choices" ADD CONSTRAINT "workflow_choices_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_choices" ADD CONSTRAINT "workflow_choices_chosen_by_id_people_id_fk" FOREIGN KEY ("chosen_by_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_choices" ADD CONSTRAINT "workflow_choices_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_choices_project_created_idx" ON "workflow_choices" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "workflow_choices_work_item_idx" ON "workflow_choices" USING btree ("work_item_id");--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_changes" ADD CONSTRAINT "infra_changes_gate_task_id_tasks_id_fk" FOREIGN KEY ("gate_task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_template_id_workflow_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."workflow_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD CONSTRAINT "intake_sessions_type_check" CHECK ("intake_sessions"."type" is null or "intake_sessions"."type" ~ '^[a-z][a-z0-9-]{1,39}$');--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_roles_check" CHECK (cardinality("project_members"."roles") > 0 AND "project_members"."roles" <@ ARRAY['PM','BA','SA','DEV','QC','OPS','OWNER']::text[]);--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_kind_check" CHECK ("proposals"."kind" in ('step_advance', 'create_work_item', 'priority_change', 'raise_discussion', 'record_decision', 'create_project', 'switch_workflow'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_role_check" CHECK ("tasks"."role" in ('PM', 'BA', 'SA', 'DEV', 'QC', 'OPS', 'OWNER', 'REQUESTER'));