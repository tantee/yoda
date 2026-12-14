CREATE TABLE "task_handoffs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"channel" text NOT NULL,
	"state" text NOT NULL,
	"agent_kind" text,
	"contract" jsonb NOT NULL,
	"code_hash" text,
	"code_expires_at" timestamp with time zone,
	"code_used_at" timestamp with time zone,
	"token_hash" text,
	"token_prefix" text,
	"idle_expires_at" timestamp with time zone,
	"absolute_expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"revoke_reason" text,
	"repos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"draft" jsonb,
	"bundle" jsonb,
	"knowledge_writes" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"last_ip" text,
	"cli_version" text,
	"handed_back_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_handoffs_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "task_handoffs_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "task_handoffs_kind_check" CHECK ("task_handoffs"."kind" in ('code', 'form', 'files', 'decision', 'text')),
	CONSTRAINT "task_handoffs_channel_check" CHECK ("task_handoffs"."channel" in ('cli', 'brief')),
	CONSTRAINT "task_handoffs_state_check" CHECK ("task_handoffs"."state" in ('issued', 'open', 'handed_back', 'released', 'revoked', 'expired'))
);
--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "outside_tasks" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_revoked_by_people_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_handoffs" ADD CONSTRAINT "task_handoffs_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "task_handoffs_one_live" ON "task_handoffs" USING btree ("task_id") WHERE "task_handoffs"."state" in ('issued', 'open');--> statement-breakpoint
CREATE INDEX "task_handoffs_person_idx" ON "task_handoffs" USING btree ("person_id","state");--> statement-breakpoint
CREATE INDEX "task_handoffs_item_idx" ON "task_handoffs" USING btree ("work_item_id");