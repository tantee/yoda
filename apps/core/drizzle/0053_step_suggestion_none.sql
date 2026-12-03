ALTER TABLE "step_suggestions" DROP CONSTRAINT "step_suggestions_action_check";--> statement-breakpoint
ALTER TABLE "step_suggestions" DROP CONSTRAINT "step_suggestions_outcome_check";--> statement-breakpoint
ALTER TABLE "work_items" ALTER COLUMN "adaptations" SET DEFAULT '{"added":[],"skipped":[],"autoSkipped":[]}'::jsonb;--> statement-breakpoint
ALTER TABLE "step_suggestions" ADD CONSTRAINT "step_suggestions_action_check" CHECK ("step_suggestions"."action" in ('skip', 'add', 'none'));--> statement-breakpoint
ALTER TABLE "step_suggestions" ADD CONSTRAINT "step_suggestions_outcome_check" CHECK ("step_suggestions"."outcome" in ('applied', 'proposed', 'accepted', 'rejected', 'superseded', 'none'));