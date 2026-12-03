CREATE TABLE "chat_repo_reads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid,
	"project_id" uuid NOT NULL,
	"repo_id" uuid,
	"conversation_id" uuid,
	"tool" text NOT NULL,
	"path" text DEFAULT '' NOT NULL,
	"query" text,
	"bytes" integer DEFAULT 0 NOT NULL,
	"outcome" text NOT NULL,
	"redactions" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "proposals" DROP CONSTRAINT "proposals_kind_check";--> statement-breakpoint
DROP INDEX "conversations_one_personal";--> statement-breakpoint
ALTER TABLE "channel_chat_prefs" ADD COLUMN "active_conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "title_auto" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "pinned" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "focus_project_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "summary_upto_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "summary_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "aliases" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_repo_reads" ADD CONSTRAINT "chat_repo_reads_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_repo_reads" ADD CONSTRAINT "chat_repo_reads_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_repo_reads" ADD CONSTRAINT "chat_repo_reads_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_repo_reads" ADD CONSTRAINT "chat_repo_reads_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_repo_reads_project_idx" ON "chat_repo_reads" USING btree ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "channel_chat_prefs" ADD CONSTRAINT "channel_chat_prefs_active_conversation_id_conversations_id_fk" FOREIGN KEY ("active_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_focus_project_id_projects_id_fk" FOREIGN KEY ("focus_project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversations_owner_idx" ON "conversations" USING btree ("owner_id","kind");--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_kind_check" CHECK ("proposals"."kind" in ('step_advance', 'create_work_item', 'priority_change', 'raise_discussion', 'record_decision', 'create_project'));--> statement-breakpoint
-- Each person's existing assistant conversation becomes their first one, titled as before ("my assistant") and kept
-- from AI renaming.
UPDATE "conversations" SET "title" = 'ผู้ช่วยของฉัน', "title_auto" = false WHERE "kind" in ('personal', 'intake');
