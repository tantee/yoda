CREATE TABLE "step_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"template_key" text NOT NULL,
	"step_key" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"reason" jsonb NOT NULL,
	"confidence" text NOT NULL,
	"outcome" text NOT NULL,
	"proposal_id" uuid,
	"decided_by_id" uuid,
	"decided_at" timestamp with time zone,
	"no_ai" boolean DEFAULT true NOT NULL,
	"sensitive" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "step_suggestions_action_check" CHECK ("step_suggestions"."action" in ('skip', 'add')),
	CONSTRAINT "step_suggestions_outcome_check" CHECK ("step_suggestions"."outcome" in ('applied', 'proposed', 'accepted', 'rejected', 'superseded')),
	CONSTRAINT "step_suggestions_confidence_check" CHECK ("step_suggestions"."confidence" in ('high', 'medium', 'low'))
);
--> statement-breakpoint
ALTER TABLE "proposals" DROP CONSTRAINT "proposals_kind_check";--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "adaptations" jsonb DEFAULT '{"added":[],"skipped":[]}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "step_suggestions" ADD CONSTRAINT "step_suggestions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_suggestions" ADD CONSTRAINT "step_suggestions_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_suggestions" ADD CONSTRAINT "step_suggestions_proposal_id_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_suggestions" ADD CONSTRAINT "step_suggestions_decided_by_id_people_id_fk" FOREIGN KEY ("decided_by_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "step_suggestions_item_step_idx" ON "step_suggestions" USING btree ("work_item_id","step_key");--> statement-breakpoint
CREATE INDEX "step_suggestions_project_created_idx" ON "step_suggestions" USING btree ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_kind_check" CHECK ("proposals"."kind" in ('step_advance', 'create_work_item', 'priority_change', 'raise_discussion', 'record_decision', 'create_project', 'switch_workflow', 'adapt_steps'));