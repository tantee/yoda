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
CREATE INDEX "requests_issue_idx" ON "requests" USING btree (("source_ref"->'issue'->>'repoId'),("source_ref"->'issue'->>'number')) WHERE "requests"."source_ref" ? 'issue';