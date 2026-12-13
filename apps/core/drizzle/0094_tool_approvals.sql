CREATE TABLE "project_command_allowances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"repo_id" uuid,
	"tool" text NOT NULL,
	"command" text NOT NULL,
	"normalized_hash" text NOT NULL,
	"from_approval_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid
);
--> statement-breakpoint
CREATE TABLE "tool_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"repo_id" uuid,
	"request_key" text NOT NULL,
	"tool" text NOT NULL,
	"command" text NOT NULL,
	"normalized" text NOT NULL,
	"normalized_hash" text NOT NULL,
	"cwd" text DEFAULT '.' NOT NULL,
	"purpose" text,
	"why" text NOT NULL,
	"binding" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" text,
	"decider_id" uuid,
	"scope" text,
	"note" text,
	"ai_risk" text,
	"ai_reason" text,
	"wait_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "tool_approvals_status_check" CHECK ("tool_approvals"."status" in ('pending', 'approved', 'denied', 'expired')),
	CONSTRAINT "tool_approvals_decided_by_check" CHECK ("tool_approvals"."decided_by" is null or "tool_approvals"."decided_by" in ('rule', 'ai', 'person', 'policy', 'timeout')),
	CONSTRAINT "tool_approvals_scope_check" CHECK ("tool_approvals"."scope" is null or "tool_approvals"."scope" in ('once', 'always'))
);
--> statement-breakpoint
ALTER TABLE "project_command_allowances" ADD CONSTRAINT "project_command_allowances_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_command_allowances" ADD CONSTRAINT "project_command_allowances_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_command_allowances" ADD CONSTRAINT "project_command_allowances_from_approval_id_tool_approvals_id_fk" FOREIGN KEY ("from_approval_id") REFERENCES "public"."tool_approvals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_command_allowances" ADD CONSTRAINT "project_command_allowances_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_command_allowances" ADD CONSTRAINT "project_command_allowances_revoked_by_people_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD CONSTRAINT "tool_approvals_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD CONSTRAINT "tool_approvals_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD CONSTRAINT "tool_approvals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD CONSTRAINT "tool_approvals_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD CONSTRAINT "tool_approvals_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD CONSTRAINT "tool_approvals_decider_id_people_id_fk" FOREIGN KEY ("decider_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_command_allowances_match_idx" ON "project_command_allowances" USING btree ("project_id","normalized_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "tool_approvals_request_idx" ON "tool_approvals" USING btree ("run_id","request_key");--> statement-breakpoint
CREATE INDEX "tool_approvals_task_idx" ON "tool_approvals" USING btree ("task_id","created_at");