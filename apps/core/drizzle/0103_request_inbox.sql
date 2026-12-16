CREATE SEQUENCE "public"."request_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1001 CACHE 1;--> statement-breakpoint
CREATE TABLE "request_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"author_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_messages_kind_check" CHECK ("request_messages"."kind" in ('question', 'answer'))
);
--> statement-breakpoint
CREATE TABLE "request_requesters" (
	"request_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"role" text DEFAULT 'original' NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_requesters_request_id_person_id_pk" PRIMARY KEY("request_id","person_id"),
	CONSTRAINT "request_requesters_role_check" CHECK ("request_requesters"."role" in ('original', 'merged', 'me_too', 'added'))
);
--> statement-breakpoint
CREATE TABLE "requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" integer DEFAULT nextval('request_number_seq') NOT NULL,
	"project_id" uuid,
	"title" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"request_type" text,
	"priority" text DEFAULT 'normal' NOT NULL,
	"template_key" text,
	"intake" jsonb,
	"attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"source" text NOT NULL,
	"source_ref" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'new' NOT NULL,
	"state_reason" text,
	"state_note" text,
	"defer_until" date,
	"filed_by" uuid,
	"work_item_id" uuid,
	"converted_by" text,
	"merged_into_id" uuid,
	"split_from_id" uuid,
	"state_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "requests_number_unique" UNIQUE("number"),
	CONSTRAINT "requests_state_check" CHECK ("requests"."state" in ('new', 'triaging', 'needs_info', 'ready', 'deferred', 'parked', 'merged', 'split', 'converted', 'rejected', 'withdrawn')),
	CONSTRAINT "requests_source_check" CHECK ("requests"."source" in ('chat', 'line', 'telegram', 'bot', 'tester', 'discussion', 'meeting', 'agent', 'gitlab', 'manual', 'migrated')),
	CONSTRAINT "requests_priority_check" CHECK ("requests"."priority" in ('low', 'normal', 'high', 'urgent')),
	CONSTRAINT "requests_converted_by_check" CHECK ("requests"."converted_by" is null or "requests"."converted_by" in ('person', 'auto')),
	CONSTRAINT "requests_type_check" CHECK ("requests"."request_type" is null or "requests"."request_type" ~ '^[a-z][a-z0-9-]{1,39}$'),
	CONSTRAINT "requests_converted_check" CHECK ("requests"."state" <> 'converted' or "requests"."work_item_id" is not null or "requests"."converted_by" is not null)
);
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "request_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "triage" jsonb DEFAULT '{"enabled":true}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD COLUMN "request_id" uuid;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "request_id" uuid;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "triaged_by" uuid;--> statement-breakpoint
ALTER TABLE "request_messages" ADD CONSTRAINT "request_messages_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_messages" ADD CONSTRAINT "request_messages_author_id_people_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_requesters" ADD CONSTRAINT "request_requesters_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_requesters" ADD CONSTRAINT "request_requesters_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_filed_by_people_id_fk" FOREIGN KEY ("filed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_merged_into_id_requests_id_fk" FOREIGN KEY ("merged_into_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_split_from_id_requests_id_fk" FOREIGN KEY ("split_from_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_messages_request_idx" ON "request_messages" USING btree ("request_id","created_at");--> statement-breakpoint
CREATE INDEX "request_requesters_person_idx" ON "request_requesters" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "requests_project_state_idx" ON "requests" USING btree ("project_id","state");--> statement-breakpoint
CREATE INDEX "requests_work_item_idx" ON "requests" USING btree ("work_item_id") WHERE "requests"."work_item_id" is not null;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_triaged_by_people_id_fk" FOREIGN KEY ("triaged_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "events_request_seq_idx" ON "events" USING btree ("request_id","seq") WHERE "events"."request_id" is not null;--> statement-breakpoint
-- Request triage (1.90.0, docs/design/request-triage.md §14.4): every pending create_work_item proposal becomes a request
-- in its project's inbox (source `migrated`, its age kept), and the proposal is superseded. Proposals a PM declined in
-- the last 30 days become rejected requests, so the requester's list keeps showing them for the rest of their 30 days.
INSERT INTO "requests" ("project_id", "title", "summary", "request_type", "priority", "template_key", "intake", "attachment_ids", "source", "source_ref", "state", "state_reason", "state_note", "filed_by", "state_changed_at", "created_at", "updated_at")
SELECT
	p."project_id",
	left(coalesce(nullif(btrim(p."payload"->>'title'), ''), nullif(btrim(p."summary"), ''), 'คำขอ'), 200),
	left(coalesce(p."payload"->>'description', ''), 10000),
	CASE WHEN (p."payload"->>'requestType') ~ '^[a-z][a-z0-9-]{1,39}$' THEN p."payload"->>'requestType' END,
	CASE WHEN (p."payload"->>'priority') IN ('low', 'normal', 'high', 'urgent') THEN p."payload"->>'priority' ELSE 'normal' END,
	nullif(p."payload"->>'templateKey', ''),
	CASE WHEN jsonb_typeof(p."payload"->'intake') = 'object' THEN p."payload"->'intake' END,
	coalesce((
		SELECT array_agg(x::uuid)
		FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p."payload"->'attachmentIds') = 'array' THEN p."payload"->'attachmentIds' ELSE '[]'::jsonb END) AS x
		WHERE x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
	), '{}'::uuid[]),
	'migrated',
	jsonb_strip_nulls(jsonb_build_object(
		'proposalId', p."id"::text,
		'choiceId', CASE WHEN (p."payload"->>'choiceId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p."payload"->>'choiceId' END,
		'agentTaskId', CASE WHEN (p."payload"->>'agentTaskId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p."payload"->>'agentTaskId' END,
		'fromWorkItemId', CASE WHEN (p."payload"->>'fromWorkItemId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p."payload"->>'fromWorkItemId' END
	)),
	CASE WHEN p."state" = 'pending' THEN 'new' ELSE 'rejected' END,
	CASE WHEN p."state" = 'rejected' THEN 'ทีมไม่ได้รับคำขอนี้ไปดำเนินการ' END,
	p."decision_note",
	-- Filed by: the person it was made for, only when it names someone else as the requester (as fileRequest stores it).
	CASE WHEN (p."payload"->>'requesterId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		AND EXISTS (SELECT 1 FROM "people" y WHERE y."id"::text = p."payload"->>'requesterId')
		AND (p."payload"->>'requesterId')::uuid IS DISTINCT FROM p."on_behalf_of"
		THEN p."on_behalf_of" END,
	coalesce(p."decided_at", p."created_at"),
	p."created_at",
	coalesce(p."decided_at", p."created_at")
FROM "proposals" p
WHERE p."kind" = 'create_work_item'
	AND (p."state" = 'pending' OR (p."state" = 'rejected' AND p."decided_at" > now() - interval '30 days'))
	-- Safe to run again (a restore): a proposal already moved is not copied twice.
	AND NOT EXISTS (SELECT 1 FROM "requests" q WHERE q."source" = 'migrated' AND q."source_ref"->>'proposalId' = p."id"::text)
ORDER BY p."created_at", p."id";
--> statement-breakpoint
-- The requester: the person the proposal named, else the person it was made for.
INSERT INTO "request_requesters" ("request_id", "person_id", "role", "added_at")
SELECT x."request_id", x."person_id", 'original', x."created_at"
FROM (
	SELECT r."id" AS "request_id", r."created_at", coalesce(
			CASE WHEN (p."payload"->>'requesterId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND EXISTS (SELECT 1 FROM "people" y WHERE y."id"::text = p."payload"->>'requesterId') THEN (p."payload"->>'requesterId')::uuid END,
			p."on_behalf_of"
		) AS "person_id"
	FROM "requests" r
	JOIN "proposals" p ON p."id"::text = r."source_ref"->>'proposalId'
	WHERE r."source" = 'migrated'
) x
WHERE x."person_id" IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE "proposals" SET "state" = 'superseded', "decided_at" = now(), "decision_note" = 'moved to the request inbox (1.90.0)'
WHERE "kind" = 'create_work_item' AND "state" = 'pending';
