ALTER TABLE "agent_tasks" ADD COLUMN "apply" jsonb;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "apply_due_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "agent_tasks_apply_due_idx" ON "agent_tasks" USING btree ("apply_due_at") WHERE "agent_tasks"."apply_due_at" is not null;