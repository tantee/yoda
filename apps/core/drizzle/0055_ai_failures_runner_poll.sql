CREATE TABLE "ai_failures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"feature" text NOT NULL,
	"job" text,
	"project_id" uuid,
	"conversation_id" uuid,
	"provider" text,
	"model" text,
	"error_class" text NOT NULL,
	"message" text,
	"latency_ms" integer
);
--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "last_poll" jsonb;--> statement-breakpoint
ALTER TABLE "ai_failures" ADD CONSTRAINT "ai_failures_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_failures" ADD CONSTRAINT "ai_failures_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_failures_created_idx" ON "ai_failures" USING btree ("created_at");