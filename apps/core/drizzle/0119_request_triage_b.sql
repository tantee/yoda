CREATE TABLE "request_labels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"name" jsonb NOT NULL,
	"color" text DEFAULT 'slate' NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_labels_color_check" CHECK ("request_labels"."color" in ('slate', 'sage', 'teal', 'sky', 'indigo', 'plum', 'rose', 'sand'))
);
--> statement-breakpoint
CREATE TABLE "request_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"target_request_id" uuid,
	"target_work_item_id" uuid,
	"kind" text NOT NULL,
	"score" real NOT NULL,
	"method" text DEFAULT 'embedding' NOT NULL,
	"ai_verdict" text,
	"reason" text,
	"dismissed_by" uuid,
	"dismissed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_links_one_target" CHECK (("request_links"."target_request_id" is null) <> ("request_links"."target_work_item_id" is null)),
	CONSTRAINT "request_links_kind_check" CHECK ("request_links"."kind" in ('possible_duplicate', 'similar')),
	CONSTRAINT "request_links_method_check" CHECK ("request_links"."method" in ('embedding', 'title')),
	CONSTRAINT "request_links_verdict_check" CHECK ("request_links"."ai_verdict" is null or "request_links"."ai_verdict" in ('same', 'related', 'different'))
);
--> statement-breakpoint
ALTER TABLE "request_messages" DROP CONSTRAINT "request_messages_kind_check";--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "request_similarity" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD COLUMN "triage" jsonb;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "label_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "stream_id" uuid;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "impact" integer;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "urgency" integer;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "priority_override" jsonb;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "ai_suggestion" jsonb;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "working_text" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "embedding" vector(1024);--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "embedded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "labels" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "embedding" vector(1024);--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "embedded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "request_labels" ADD CONSTRAINT "request_labels_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_labels" ADD CONSTRAINT "request_labels_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_links" ADD CONSTRAINT "request_links_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_links" ADD CONSTRAINT "request_links_target_request_id_requests_id_fk" FOREIGN KEY ("target_request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_links" ADD CONSTRAINT "request_links_target_work_item_id_work_items_id_fk" FOREIGN KEY ("target_work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_links" ADD CONSTRAINT "request_links_dismissed_by_people_id_fk" FOREIGN KEY ("dismissed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_labels_project_idx" ON "request_labels" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "request_links_request_unique" ON "request_links" USING btree ("request_id","target_request_id") WHERE "request_links"."target_request_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "request_links_item_unique" ON "request_links" USING btree ("request_id","target_work_item_id") WHERE "request_links"."target_work_item_id" is not null;--> statement-breakpoint
CREATE INDEX "request_links_target_request_idx" ON "request_links" USING btree ("target_request_id");--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_stream_id_streams_id_fk" FOREIGN KEY ("stream_id") REFERENCES "public"."streams"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "requests_embedding_hnsw_idx" ON "requests" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "requests_title_trgm_idx" ON "requests" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "work_items_embedding_hnsw_idx" ON "work_items" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "work_items_title_trgm_idx" ON "work_items" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
ALTER TABLE "request_messages" ADD CONSTRAINT "request_messages_kind_check" CHECK ("request_messages"."kind" in ('question', 'answer', 'me_too'));--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_impact_check" CHECK ("requests"."impact" is null or "requests"."impact" between 1 and 3);--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_urgency_check" CHECK ("requests"."urgency" is null or "requests"."urgency" between 1 and 3);--> statement-breakpoint
-- A work item's embedding is of its title and description: an edit of either drops it, and the work-item-embed job
-- embeds it again (security review of #219, N2).
CREATE FUNCTION work_items_embedding_stale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.title IS DISTINCT FROM OLD.title OR NEW.description IS DISTINCT FROM OLD.description THEN
    NEW.embedding := NULL;
    NEW.embedded_at := NULL;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER work_items_embedding_stale BEFORE UPDATE OF title, description ON "work_items" FOR EACH ROW EXECUTE FUNCTION work_items_embedding_stale();