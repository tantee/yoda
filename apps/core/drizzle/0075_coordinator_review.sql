CREATE TABLE "coordinator_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"phase_id" uuid NOT NULL,
	"child_item_id" uuid NOT NULL,
	"merge_request_id" uuid,
	"code_task_id" uuid,
	"round" integer NOT NULL,
	"head_sha" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"agent_task_id" uuid,
	"writer_runner_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"writer_model" text,
	"reviewer_runner_id" uuid,
	"reviewer_model" text,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" text,
	"reason" text,
	"sent_back_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "coordinator_reviews_state_check" CHECK ("coordinator_reviews"."state" in ('queued', 'running', 'clean', 'blocking', 'failed', 'cancelled')),
	CONSTRAINT "coordinator_reviews_round_check" CHECK ("coordinator_reviews"."round" between 1 and 99)
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_preset_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_origin_check";--> statement-breakpoint
ALTER TABLE "coordinator_log" DROP CONSTRAINT "coordinator_log_code_check";--> statement-breakpoint
ALTER TABLE "coordinator_questions" DROP CONSTRAINT "coordinator_questions_reason_check";--> statement-breakpoint
ALTER TABLE "coordinator_questions" DROP CONSTRAINT "coordinator_questions_recommended_check";--> statement-breakpoint
ALTER TABLE "coordinator_questions" DROP CONSTRAINT "coordinator_questions_answer_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "excluded_runner_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "review_gate_task_id" uuid;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "review_gate_held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "review_gate_opened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "review_gate_reason" text;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "review_gate_by" uuid;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "review_gate_note" text;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "review_extra_round" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "coordinator_reviews" ADD CONSTRAINT "coordinator_reviews_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_reviews" ADD CONSTRAINT "coordinator_reviews_phase_id_work_item_phases_id_fk" FOREIGN KEY ("phase_id") REFERENCES "public"."work_item_phases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_reviews" ADD CONSTRAINT "coordinator_reviews_child_item_id_work_items_id_fk" FOREIGN KEY ("child_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_reviews" ADD CONSTRAINT "coordinator_reviews_merge_request_id_merge_requests_id_fk" FOREIGN KEY ("merge_request_id") REFERENCES "public"."merge_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_reviews" ADD CONSTRAINT "coordinator_reviews_code_task_id_tasks_id_fk" FOREIGN KEY ("code_task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_reviews" ADD CONSTRAINT "coordinator_reviews_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_reviews" ADD CONSTRAINT "coordinator_reviews_reviewer_runner_id_runners_id_fk" FOREIGN KEY ("reviewer_runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coordinator_reviews_phase_idx" ON "coordinator_reviews" USING btree ("phase_id","created_at");--> statement-breakpoint
CREATE INDEX "coordinator_reviews_item_idx" ON "coordinator_reviews" USING btree ("work_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "coordinator_reviews_agent_task_idx" ON "coordinator_reviews" USING btree ("agent_task_id") WHERE "coordinator_reviews"."agent_task_id" is not null;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD CONSTRAINT "work_item_phases_review_gate_by_people_id_fk" FOREIGN KEY ("review_gate_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom', 'refresh', 'agenda', 'minutes', 'deck', 'report', 'translate', 'review', 'analysis', 'tests', 'research', 'infra-change', 'resolve-conflicts', 'ui-mockup', 'independent-review'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_origin_check" CHECK ("agent_tasks"."origin" in ('person', 'secretary', 'workflow', 'schedule', 'coordinator'));--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_code_check" CHECK ("coordinator_log"."code" in ('signal_raised', 'signal_cleared', 'phase_state', 'phase_progress', 'watch_started', 'notified', 'digest_sent', 'paused', 'resumed', 'acted', 'asked', 'answered', 'reminded', 'escalated', 'forwarded', 'withdrawn', 'phase_hold', 'phase_resume', 'skipped', 'review_started', 'review_done', 'review_skipped', 'review_limit', 'review_gate'));--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_reason_check" CHECK ("coordinator_questions"."reason" in ('runner_gone', 'repeated_rework', 'checks_failing', 'retries_used', 'moves_used', 'review_limit'));--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_recommended_check" CHECK ("coordinator_questions"."recommended" in ('move_now', 'wait', 'retry', 'split', 'send_back', 'take_over', 'person_review', 'fix_again'));--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_answer_check" CHECK ("coordinator_questions"."answer" is null or "coordinator_questions"."answer" in ('move_now', 'wait', 'retry', 'split', 'send_back', 'take_over', 'person_review', 'fix_again'));