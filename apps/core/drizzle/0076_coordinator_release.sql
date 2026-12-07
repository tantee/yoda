CREATE TABLE "coordinator_replans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"trigger_key" text NOT NULL,
	"trigger" text NOT NULL,
	"phase_id" uuid,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"why" text,
	"question_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coordinator_replans_trigger_check" CHECK ("coordinator_replans"."trigger" in ('new_scope', 'split', 'send_back')),
	CONSTRAINT "coordinator_replans_outcome_check" CHECK ("coordinator_replans"."outcome" in ('pending', 'proposed', 'none', 'invalid', 'skipped', 'applied', 'kept', 'moot'))
);
--> statement-breakpoint
ALTER TABLE "coordinator_log" DROP CONSTRAINT "coordinator_log_code_check";--> statement-breakpoint
ALTER TABLE "coordinator_questions" DROP CONSTRAINT "coordinator_questions_reason_check";--> statement-breakpoint
ALTER TABLE "coordinator_questions" DROP CONSTRAINT "coordinator_questions_recommended_check";--> statement-breakpoint
ALTER TABLE "coordinator_questions" DROP CONSTRAINT "coordinator_questions_answer_check";--> statement-breakpoint
ALTER TABLE "coordinator_states" ADD COLUMN "merge_order_key" text;--> statement-breakpoint
ALTER TABLE "coordinator_states" ADD COLUMN "release_plan_key" text;--> statement-breakpoint
ALTER TABLE "coordinator_replans" ADD CONSTRAINT "coordinator_replans_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_replans" ADD CONSTRAINT "coordinator_replans_phase_id_work_item_phases_id_fk" FOREIGN KEY ("phase_id") REFERENCES "public"."work_item_phases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_replans" ADD CONSTRAINT "coordinator_replans_question_id_coordinator_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."coordinator_questions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "coordinator_replans_trigger_idx" ON "coordinator_replans" USING btree ("work_item_id","trigger_key");--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_code_check" CHECK ("coordinator_log"."code" in ('signal_raised', 'signal_cleared', 'phase_state', 'phase_progress', 'watch_started', 'notified', 'digest_sent', 'paused', 'resumed', 'acted', 'asked', 'answered', 'reminded', 'escalated', 'forwarded', 'withdrawn', 'phase_hold', 'phase_resume', 'skipped', 'review_started', 'review_done', 'review_skipped', 'review_limit', 'review_gate', 'replan', 'merge_order', 'release_plan'));--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_reason_check" CHECK ("coordinator_questions"."reason" in ('runner_gone', 'repeated_rework', 'checks_failing', 'retries_used', 'moves_used', 'review_limit', 'replan'));--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_recommended_check" CHECK ("coordinator_questions"."recommended" in ('move_now', 'wait', 'retry', 'split', 'send_back', 'take_over', 'person_review', 'fix_again', 'apply_replan', 'keep_plan'));--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_answer_check" CHECK ("coordinator_questions"."answer" is null or "coordinator_questions"."answer" in ('move_now', 'wait', 'retry', 'split', 'send_back', 'take_over', 'person_review', 'fix_again', 'apply_replan', 'keep_plan'));