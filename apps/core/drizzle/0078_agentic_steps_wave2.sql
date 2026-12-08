ALTER TABLE "ai_step_runs" DROP CONSTRAINT "ai_step_runs_kind_check";--> statement-breakpoint
ALTER TABLE "ai_step_runs" DROP CONSTRAINT "ai_step_runs_subject_check";--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD COLUMN "work_item_id" uuid;--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD COLUMN "agenda_item_id" uuid;--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD CONSTRAINT "ai_step_runs_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD CONSTRAINT "ai_step_runs_agenda_item_id_agenda_items_id_fk" FOREIGN KEY ("agenda_item_id") REFERENCES "public"."agenda_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_step_runs_work_item_idx" ON "ai_step_runs" USING btree ("work_item_id","started_at");--> statement-breakpoint
CREATE INDEX "ai_step_runs_agenda_item_idx" ON "ai_step_runs" USING btree ("agenda_item_id","started_at");--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD CONSTRAINT "ai_step_runs_kind_check" CHECK ("ai_step_runs"."kind" in ('draft', 'brief', 'phase_plan', 'deck', 'ask'));--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD CONSTRAINT "ai_step_runs_subject_check" CHECK (("ai_step_runs"."task_id" is not null)::int + ("ai_step_runs"."discussion_id" is not null)::int + ("ai_step_runs"."work_item_id" is not null)::int + ("ai_step_runs"."agenda_item_id" is not null)::int = 1);