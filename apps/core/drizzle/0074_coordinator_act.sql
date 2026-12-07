CREATE TABLE "coordinator_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"phase_id" uuid,
	"reason" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"asked_to" uuid NOT NULL,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reminded_at" timestamp with time zone,
	"escalated_at" timestamp with time zone,
	"choices" text[] NOT NULL,
	"recommended" text NOT NULL,
	"recommended_by" text DEFAULT 'rules' NOT NULL,
	"ai_reason" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"answer" text,
	"note" text,
	"answered_by" uuid,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "coordinator_questions_state_check" CHECK ("coordinator_questions"."state" in ('open', 'queued', 'answered', 'withdrawn')),
	CONSTRAINT "coordinator_questions_reason_check" CHECK ("coordinator_questions"."reason" in ('runner_gone', 'repeated_rework', 'checks_failing', 'retries_used', 'moves_used')),
	CONSTRAINT "coordinator_questions_recommended_check" CHECK ("coordinator_questions"."recommended" in ('move_now', 'wait', 'retry', 'split', 'send_back', 'take_over')),
	CONSTRAINT "coordinator_questions_answer_check" CHECK ("coordinator_questions"."answer" is null or "coordinator_questions"."answer" in ('move_now', 'wait', 'retry', 'split', 'send_back', 'take_over'))
);
--> statement-breakpoint
ALTER TABLE "coordinator_log" DROP CONSTRAINT "coordinator_log_kind_check";--> statement-breakpoint
ALTER TABLE "coordinator_log" DROP CONSTRAINT "coordinator_log_code_check";--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "hold_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "hold_by" uuid;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "hold_reason" text;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD COLUMN "manual_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_phase_id_work_item_phases_id_fk" FOREIGN KEY ("phase_id") REFERENCES "public"."work_item_phases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_asked_to_people_id_fk" FOREIGN KEY ("asked_to") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_questions" ADD CONSTRAINT "coordinator_questions_answered_by_people_id_fk" FOREIGN KEY ("answered_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coordinator_questions_item_idx" ON "coordinator_questions" USING btree ("work_item_id","state");--> statement-breakpoint
CREATE INDEX "coordinator_questions_person_idx" ON "coordinator_questions" USING btree ("asked_to","state");--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD CONSTRAINT "work_item_phases_hold_by_people_id_fk" FOREIGN KEY ("hold_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_kind_check" CHECK ("coordinator_log"."kind" in ('watch', 'auto', 'propose', 'person', 'system'));--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_code_check" CHECK ("coordinator_log"."code" in ('signal_raised', 'signal_cleared', 'phase_state', 'phase_progress', 'watch_started', 'notified', 'digest_sent', 'paused', 'resumed', 'acted', 'asked', 'answered', 'reminded', 'escalated', 'forwarded', 'withdrawn', 'phase_hold', 'phase_resume', 'skipped'));