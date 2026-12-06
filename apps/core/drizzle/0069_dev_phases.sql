CREATE TABLE "phase_plans" (
	"work_item_id" uuid PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"branch_mode" text DEFAULT 'after-merge' NOT NULL,
	"source" text DEFAULT 'ai' NOT NULL,
	"reason" jsonb,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "phase_plans_state_check" CHECK ("phase_plans"."state" in ('planning', 'proposed', 'confirmed', 'single')),
	CONSTRAINT "phase_plans_branch_mode_check" CHECK ("phase_plans"."branch_mode" in ('after-merge', 'stacked')),
	CONSTRAINT "phase_plans_source_check" CHECK ("phase_plans"."source" in ('ai', 'person'))
);
--> statement-breakpoint
CREATE TABLE "work_item_phases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"title" text NOT NULL,
	"scope" text DEFAULT '' NOT NULL,
	"acceptance" text DEFAULT '' NOT NULL,
	"test_cases" text DEFAULT '' NOT NULL,
	"depends_on" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"ships_separately" boolean DEFAULT false NOT NULL,
	"feature_flag" text,
	"branch_mode" text,
	"state" text DEFAULT 'planned' NOT NULL,
	"child_item_id" uuid,
	"cancel_reason" text,
	"redo_feedback" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_item_phases_state_check" CHECK ("work_item_phases"."state" in ('planned', 'running', 'held', 'done', 'cancelled')),
	CONSTRAINT "work_item_phases_branch_mode_check" CHECK ("work_item_phases"."branch_mode" is null or "work_item_phases"."branch_mode" in ('after-merge', 'stacked'))
);
--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "phase_plans" ADD CONSTRAINT "phase_plans_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phase_plans" ADD CONSTRAINT "phase_plans_confirmed_by_people_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD CONSTRAINT "work_item_phases_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_phases" ADD CONSTRAINT "work_item_phases_child_item_id_work_items_id_fk" FOREIGN KEY ("child_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_item_phases_item_idx" ON "work_item_phases" USING btree ("work_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_phases_child_unique" ON "work_item_phases" USING btree ("child_item_id");--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_parent_id_work_items_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_items_parent_idx" ON "work_items" USING btree ("parent_id");