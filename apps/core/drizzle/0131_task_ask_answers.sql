ALTER TABLE "task_asks" ADD COLUMN "question" text;--> statement-breakpoint
ALTER TABLE "task_asks" ADD COLUMN "answer" jsonb;--> statement-breakpoint
ALTER TABLE "task_asks" ADD COLUMN "failed" text;