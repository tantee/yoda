CREATE TABLE "request_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"project_id" uuid,
	"name" text NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"filters" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_views_shared_check" CHECK (not "request_views"."shared" or "request_views"."project_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "work_item_requesters" (
	"work_item_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"from_request_id" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_item_requesters_work_item_id_person_id_pk" PRIMARY KEY("work_item_id","person_id")
);
--> statement-breakpoint
ALTER TABLE "requests" DROP CONSTRAINT "requests_source_check";--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "merge_undo" jsonb;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "triager_id" uuid;--> statement-breakpoint
ALTER TABLE "request_views" ADD CONSTRAINT "request_views_owner_id_people_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_views" ADD CONSTRAINT "request_views_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_requesters" ADD CONSTRAINT "work_item_requesters_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_requesters" ADD CONSTRAINT "work_item_requesters_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_requesters" ADD CONSTRAINT "work_item_requesters_from_request_id_requests_id_fk" FOREIGN KEY ("from_request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_views_owner_idx" ON "request_views" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "request_views_project_idx" ON "request_views" USING btree ("project_id") WHERE "request_views"."shared";--> statement-breakpoint
CREATE INDEX "work_item_requesters_person_idx" ON "work_item_requesters" USING btree ("person_id");--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_triager_id_people_id_fk" FOREIGN KEY ("triager_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "requests_merged_into_idx" ON "requests" USING btree ("merged_into_id") WHERE "requests"."merged_into_id" is not null;--> statement-breakpoint
CREATE INDEX "requests_split_from_idx" ON "requests" USING btree ("split_from_id") WHERE "requests"."split_from_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "requests_issue_idx" ON "requests" USING btree (("source_ref"->'issue'->>'repoId'),("source_ref"->'issue'->>'number')) WHERE "requests"."source_ref" ? 'issue';--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_source_check" CHECK ("requests"."source" in ('chat', 'line', 'telegram', 'bot', 'tester', 'discussion', 'meeting', 'agent', 'gitlab', 'manual', 'migrated', 'project', 'github'));--> statement-breakpoint
-- Phase C (§12.3): the me-too joiners (phase B) of a request that became its own work item (mode `new`) follow it.
-- A request attached to someone else's work is left out: that work stays hidden from its people (security review M1).
INSERT INTO "work_item_requesters" ("work_item_id", "person_id", "from_request_id", "added_at")
SELECT r."work_item_id", rr."person_id", r."id", rr."added_at"
FROM "requests" r
JOIN "request_requesters" rr ON rr."request_id" = r."id"
JOIN "work_items" w ON w."id" = r."work_item_id"
WHERE r."state" = 'converted' AND rr."role" IN ('merged', 'me_too') AND rr."person_id" IS DISTINCT FROM w."requester_id"
  AND EXISTS (
    SELECT 1 FROM "events" e
    WHERE e."request_id" = r."id" AND e."work_item_id" = r."work_item_id" AND e."type" = 'request.converted'
      AND coalesce(e."payload"->>'mode', 'new') <> 'attach'
  )
ON CONFLICT DO NOTHING;
