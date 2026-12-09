CREATE TABLE "time_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"date" date NOT NULL,
	"minutes" integer NOT NULL,
	"start_time" text,
	"end_time" text,
	"project_id" uuid,
	"work_item_id" uuid,
	"task_id" uuid,
	"agenda_id" uuid,
	"category" text NOT NULL,
	"description" text NOT NULL,
	"private_note" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_entries_minutes_check" CHECK ("time_entries"."minutes" between 5 and 1440 and "time_entries"."minutes" % 5 = 0),
	CONSTRAINT "time_entries_category_check" CHECK ("time_entries"."category" in ('dev', 'design', 'review', 'test', 'meeting', 'support', 'ops', 'doc', 'learning', 'admin', 'other')),
	CONSTRAINT "time_entries_source_check" CHECK ("time_entries"."source" in ('manual', 'chat', 'suggestion')),
	CONSTRAINT "time_entries_description_check" CHECK (length("time_entries"."description") between 1 and 500),
	CONSTRAINT "time_entries_note_check" CHECK (length("time_entries"."private_note") <= 2000)
);
--> statement-breakpoint
CREATE TABLE "time_entry_dismissals" (
	"person_id" uuid NOT NULL,
	"date" date NOT NULL,
	"signal_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_entry_dismissals_person_id_date_signal_key_pk" PRIMARY KEY("person_id","date","signal_key")
);
--> statement-breakpoint
CREATE TABLE "timesheet_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid,
	"subject_id" uuid NOT NULL,
	"action" text NOT NULL,
	"entry_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "timesheet_audit_action_check" CHECK ("timesheet_audit"."action" in ('view', 'export', 'create', 'update', 'delete'))
);
--> statement-breakpoint
CREATE TABLE "timesheet_prefs" (
	"person_id" uuid PRIMARY KEY NOT NULL,
	"reminder" boolean NOT NULL,
	"reminder_time" text DEFAULT '17:30' NOT NULL,
	"weekly" boolean DEFAULT true NOT NULL,
	"days" integer[] DEFAULT '{1,2,3,4,5}'::int[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "timesheet" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_agenda_id_agendas_id_fk" FOREIGN KEY ("agenda_id") REFERENCES "public"."agendas"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entry_dismissals" ADD CONSTRAINT "time_entry_dismissals_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_audit" ADD CONSTRAINT "timesheet_audit_actor_id_people_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_audit" ADD CONSTRAINT "timesheet_audit_subject_id_people_id_fk" FOREIGN KEY ("subject_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_prefs" ADD CONSTRAINT "timesheet_prefs_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "time_entries_person_date_idx" ON "time_entries" USING btree ("person_id","date");--> statement-breakpoint
CREATE INDEX "time_entries_project_date_idx" ON "time_entries" USING btree ("project_id","date");--> statement-breakpoint
CREATE INDEX "time_entries_work_item_idx" ON "time_entries" USING btree ("work_item_id");--> statement-breakpoint
CREATE INDEX "timesheet_audit_subject_idx" ON "timesheet_audit" USING btree ("subject_id","created_at");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator', 'action', 'timesheet'));