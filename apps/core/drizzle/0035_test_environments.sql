CREATE TABLE "project_test_environments" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_item_test_status" (
	"work_item_id" uuid PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"details" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_item_test_status_state_check" CHECK ("work_item_test_status"."state" in ('waiting', 'ready', 'untracked', 'unconfirmed'))
);
--> statement-breakpoint
ALTER TABLE "defect_reports" ADD COLUMN "testing_work_item_id" uuid;--> statement-breakpoint
ALTER TABLE "defect_reports" ADD COLUMN "blocks_release" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "merge_commit_sha" text;--> statement-breakpoint
ALTER TABLE "project_test_environments" ADD CONSTRAINT "project_test_environments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_test_environments" ADD CONSTRAINT "project_test_environments_updated_by_people_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_test_status" ADD CONSTRAINT "work_item_test_status_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defect_reports" ADD CONSTRAINT "defect_reports_testing_work_item_id_work_items_id_fk" FOREIGN KEY ("testing_work_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "defect_reports_testing_idx" ON "defect_reports" USING btree ("testing_work_item_id");