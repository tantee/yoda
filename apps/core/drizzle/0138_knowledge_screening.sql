ALTER TABLE "attachments" ADD COLUMN "knowledge_state" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "knowledge_reason" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "knowledge_note" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "knowledge_by" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "knowledge_person_id" uuid;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "knowledge_model" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "knowledge_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "knowledge_lineage_id" uuid;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "content_hash" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_knowledge_person_id_people_id_fk" FOREIGN KEY ("knowledge_person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_project_created_idx" ON "attachments" USING btree ("project_id","created_at") WHERE "attachments"."project_id" is not null;--> statement-breakpoint
CREATE INDEX "attachments_knowledge_lineage_idx" ON "attachments" USING btree ("knowledge_lineage_id") WHERE "attachments"."knowledge_lineage_id" is not null;--> statement-breakpoint
CREATE INDEX "knowledge_entries_attachment_idx" ON "knowledge_entries" USING btree ("attachment_id") WHERE "knowledge_entries"."attachment_id" is not null;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_knowledge_state_check" CHECK ("attachments"."knowledge_state" in ('summarized', 'kept', 'skipped'));--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_knowledge_by_check" CHECK ("attachments"."knowledge_by" in ('ai', 'rule', 'person'));--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_origin_check" CHECK ("attachments"."origin" in ('outside', 'request'));--> statement-breakpoint
-- Files from before this release that carry a staff member's name but are not staff's own: handed in from outside Yoda, or a request's.
UPDATE "attachments" a SET "origin" = 'outside' FROM "events" e WHERE e."type" = 'task.outside_upload' AND e."payload"->>'attachmentId' = a."id"::text;--> statement-breakpoint
UPDATE "attachments" a SET "origin" = 'request' FROM (SELECT DISTINCT unnest("attachment_ids") AS id FROM "requests") r WHERE r.id = a."id" AND a."origin" IS NULL;
