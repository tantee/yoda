ALTER TABLE "work_item_repos" ADD COLUMN "imported_branch" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "imported_head_sha" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "imported_author" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "imported_identities" jsonb;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "imported_repo_key" text;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "imported_by" uuid;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD COLUMN "imported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_item_repos" ADD CONSTRAINT "work_item_repos_imported_by_people_id_fk" FOREIGN KEY ("imported_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_repos_host_branch_unique" ON "work_item_repos" USING btree ("imported_repo_key","imported_branch") WHERE "work_item_repos"."imported_branch" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_repos_item_branch_unique" ON "work_item_repos" USING btree ("work_item_id") WHERE "work_item_repos"."imported_branch" is not null;