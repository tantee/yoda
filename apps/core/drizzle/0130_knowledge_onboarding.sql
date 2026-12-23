CREATE TABLE "knowledge_onboardings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"repo_id" uuid NOT NULL,
	"branch" text DEFAULT '' NOT NULL,
	"agent_task_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_onboardings_task_repo_unique" UNIQUE("agent_task_id","repo_id")
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_preset_check";--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD CONSTRAINT "knowledge_onboardings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD CONSTRAINT "knowledge_onboardings_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_onboardings" ADD CONSTRAINT "knowledge_onboardings_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_onboardings_project_idx" ON "knowledge_onboardings" USING btree ("project_id","repo_id");--> statement-breakpoint
CREATE INDEX "knowledge_onboardings_repo_idx" ON "knowledge_onboardings" USING btree ("repo_id");--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom', 'refresh', 'agenda', 'minutes', 'deck', 'report', 'translate', 'review', 'analysis', 'tests', 'research', 'infra-change', 'resolve-conflicts', 'ui-mockup', 'independent-review', 'codebase-onboarding'));