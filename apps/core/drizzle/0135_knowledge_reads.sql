ALTER TABLE "agent_tasks" ADD COLUMN "knowledge_left" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "proposes" text;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "proposal_reason" text;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "topic" text;--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD COLUMN "topics" text[] DEFAULT '{overview}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD COLUMN "review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD COLUMN "commit_sha" text;--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD COLUMN "commit_run_id" uuid;--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD COLUMN "read_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "knowledge_entries_design_idx" ON "knowledge_entries" USING btree ("project_id") WHERE "knowledge_entries"."topic" is not null and "knowledge_entries"."superseded_at" is null;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_proposes_check" CHECK ("knowledge_entries"."proposes" is null or ("knowledge_entries"."proposes" = 'retire' and "knowledge_entries"."status" = 'draft'));--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_topic_check" CHECK ("knowledge_entries"."topic" is null or "knowledge_entries"."topic" = 'design');--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD CONSTRAINT "knowledge_onboardings_topics_check" CHECK ("knowledge_onboardings"."topics" <@ array['overview', 'design', 'api', 'data', 'conventions']::text[]);--> statement-breakpoint
UPDATE "knowledge_onboardings" o SET "read_at" = r."at" FROM (SELECT "agent_task_id", max("ended_at") AS "at" FROM "agent_runs" WHERE "state" = 'succeeded' AND "agent_task_id" IS NOT NULL GROUP BY "agent_task_id") r WHERE r."agent_task_id" = o."agent_task_id" AND r."at" IS NOT NULL;
