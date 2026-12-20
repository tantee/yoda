CREATE TABLE "work_item_branches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"repo_id" uuid NOT NULL,
	"branch" text NOT NULL,
	"run_id" uuid,
	"last_pushed_sha" text NOT NULL,
	"pushed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text DEFAULT 'live' NOT NULL,
	"kept_reason" text,
	"cleaned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_item_branches_item_repo_branch_unique" UNIQUE("work_item_id","repo_id","branch"),
	CONSTRAINT "work_item_branches_state_check" CHECK ("work_item_branches"."state" in ('live', 'deleted', 'kept', 'gone'))
);
--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "cleanup_pending_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "cleanup_tried_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_item_branches" ADD CONSTRAINT "work_item_branches_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_branches" ADD CONSTRAINT "work_item_branches_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_branches" ADD CONSTRAINT "work_item_branches_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_item_branches_repo_branch_idx" ON "work_item_branches" USING btree ("repo_id","branch");