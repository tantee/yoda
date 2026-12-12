ALTER TABLE "work_item_repos" ADD COLUMN "scope_after" uuid[];--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "proceed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "proceed_by" uuid;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "proceed_reason" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "proceed_mr_id" uuid;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "proceed_head_sha" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD CONSTRAINT "work_item_repos_proceed_by_people_id_fk" FOREIGN KEY ("proceed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;