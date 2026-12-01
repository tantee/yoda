CREATE TABLE "intake_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"state" text DEFAULT 'collecting' NOT NULL,
	"type" text,
	"project_id" uuid,
	"requester_id" uuid,
	"title" text,
	"fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"questions_asked" integer DEFAULT 0 NOT NULL,
	"last_question" jsonb,
	"version" integer DEFAULT 0 NOT NULL,
	"summary" jsonb,
	"from_seq" bigint DEFAULT 0 NOT NULL,
	"work_item_id" uuid,
	"proposal_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "intake_sessions_state_check" CHECK ("intake_sessions"."state" in ('collecting', 'summarised', 'confirmed', 'cancelled')),
	CONSTRAINT "intake_sessions_type_check" CHECK ("intake_sessions"."type" is null or "intake_sessions"."type" in ('bug', 'change', 'feature', 'data', 'access'))
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "ai_intake" boolean;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "intake" jsonb;--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD CONSTRAINT "intake_sessions_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD CONSTRAINT "intake_sessions_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD CONSTRAINT "intake_sessions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD CONSTRAINT "intake_sessions_requester_id_people_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD CONSTRAINT "intake_sessions_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD CONSTRAINT "intake_sessions_proposal_id_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "intake_sessions_one_open" ON "intake_sessions" USING btree ("conversation_id") WHERE "intake_sessions"."state" in ('collecting', 'summarised');