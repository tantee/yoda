ALTER TABLE "ai_calls" ADD COLUMN "steps" integer;--> statement-breakpoint
ALTER TABLE "ai_calls" ADD COLUMN "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "ai_calls" ADD COLUMN "stop_reason" text;--> statement-breakpoint
ALTER TABLE "ai_failures" ADD COLUMN "steps" integer;--> statement-breakpoint
ALTER TABLE "ai_failures" ADD COLUMN "stop_reason" text;--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "chat_agent" jsonb DEFAULT '{"maxSteps":30,"maxSeconds":240,"reasoning":"medium"}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "trace" jsonb;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "chat_agent" jsonb DEFAULT '{"maxSteps":null,"maxSeconds":null,"reasoning":null}'::jsonb NOT NULL;