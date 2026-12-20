CREATE TABLE "xp_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"from_project_id" uuid NOT NULL,
	"to_project_id" uuid NOT NULL,
	"from_work_item_id" uuid,
	"asked_by" uuid,
	"question" text NOT NULL,
	"working_text" text DEFAULT '' NOT NULL,
	"no_ai" boolean DEFAULT false NOT NULL,
	"conversation_id" uuid,
	"state" text DEFAULT 'open' NOT NULL,
	"answer" text,
	"answered_by" uuid,
	"answered_at" timestamp with time zone,
	"saved_entry_id" uuid,
	"converted_request_id" uuid,
	"reminded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "xp_questions_state_check" CHECK ("xp_questions"."state" in ('open', 'answered', 'converted', 'withdrawn')),
	CONSTRAINT "xp_questions_two_projects_check" CHECK ("xp_questions"."from_project_id" <> "xp_questions"."to_project_id")
);
--> statement-breakpoint
ALTER TABLE "proposals" DROP CONSTRAINT "proposals_kind_check";--> statement-breakpoint
ALTER TABLE "chat_repo_reads" ADD COLUMN "reader_project_id" uuid;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "share" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "xp_questions" ADD CONSTRAINT "xp_questions_from_project_id_projects_id_fk" FOREIGN KEY ("from_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "xp_questions" ADD CONSTRAINT "xp_questions_to_project_id_projects_id_fk" FOREIGN KEY ("to_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "xp_questions" ADD CONSTRAINT "xp_questions_from_work_item_id_work_items_id_fk" FOREIGN KEY ("from_work_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "xp_questions" ADD CONSTRAINT "xp_questions_asked_by_people_id_fk" FOREIGN KEY ("asked_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "xp_questions" ADD CONSTRAINT "xp_questions_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "xp_questions" ADD CONSTRAINT "xp_questions_answered_by_people_id_fk" FOREIGN KEY ("answered_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "xp_questions" ADD CONSTRAINT "xp_questions_saved_entry_id_knowledge_entries_id_fk" FOREIGN KEY ("saved_entry_id") REFERENCES "public"."knowledge_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "xp_questions" ADD CONSTRAINT "xp_questions_converted_request_id_requests_id_fk" FOREIGN KEY ("converted_request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "xp_questions_to_idx" ON "xp_questions" USING btree ("to_project_id","state");--> statement-breakpoint
CREATE INDEX "xp_questions_from_idx" ON "xp_questions" USING btree ("from_project_id","created_at");--> statement-breakpoint
CREATE INDEX "xp_questions_asked_by_idx" ON "xp_questions" USING btree ("asked_by","created_at");--> statement-breakpoint
ALTER TABLE "chat_repo_reads" ADD CONSTRAINT "chat_repo_reads_reader_project_id_projects_id_fk" FOREIGN KEY ("reader_project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_entries_shared_idx" ON "knowledge_entries" USING btree ("project_id") WHERE "knowledge_entries"."share" <> 'none' AND "knowledge_entries"."superseded_at" IS NULL;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_share_check" CHECK ("knowledge_entries"."share" in ('none', 'related', 'department'));--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_share_scope_check" CHECK ("knowledge_entries"."share" = 'none' OR "knowledge_entries"."scope" = 'project');--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_kind_check" CHECK ("proposals"."kind" in ('step_advance', 'create_work_item', 'priority_change', 'raise_discussion', 'record_decision', 'create_project', 'switch_workflow', 'adapt_steps', 'xp_request', 'xp_question'));