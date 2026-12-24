CREATE TABLE "task_ai_drafts" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"data" jsonb,
	"text" text DEFAULT '' NOT NULL,
	"confidence" text,
	"missing" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" text,
	"agent_task_id" uuid,
	"day" text NOT NULL,
	"runs" integer DEFAULT 1 NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "task_ai_drafts" ADD CONSTRAINT "task_ai_drafts_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_ai_drafts" ADD CONSTRAINT "task_ai_drafts_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;