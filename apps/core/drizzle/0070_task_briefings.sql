CREATE TABLE "task_asks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"day" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_briefings" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"hash" text NOT NULL,
	"briefing_hash" text,
	"briefing" jsonb,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reason" text,
	"model" text,
	"day" text NOT NULL,
	"runs" integer DEFAULT 0 NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "ai_calls" ADD COLUMN "feature" text;--> statement-breakpoint
ALTER TABLE "task_asks" ADD CONSTRAINT "task_asks_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_asks" ADD CONSTRAINT "task_asks_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_briefings" ADD CONSTRAINT "task_briefings_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_asks_task_day_idx" ON "task_asks" USING btree ("task_id","day");--> statement-breakpoint
CREATE INDEX "task_asks_person_day_idx" ON "task_asks" USING btree ("person_id","day");--> statement-breakpoint
CREATE INDEX "ai_calls_task_created_idx" ON "ai_calls" USING btree ("task_id","created_at");