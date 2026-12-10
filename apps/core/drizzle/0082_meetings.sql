CREATE TABLE "meeting_attendees" (
	"agenda_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"role" text DEFAULT 'required' NOT NULL,
	"response" text DEFAULT 'pending' NOT NULL,
	"comment" text DEFAULT '' NOT NULL,
	"responded_at" timestamp with time zone,
	CONSTRAINT "meeting_attendees_agenda_id_person_id_pk" PRIMARY KEY("agenda_id","person_id"),
	CONSTRAINT "meeting_attendees_role_check" CHECK ("meeting_attendees"."role" in ('chair', 'required', 'optional')),
	CONSTRAINT "meeting_attendees_response_check" CHECK ("meeting_attendees"."response" in ('pending', 'accepted', 'declined', 'tentative'))
);
--> statement-breakpoint
CREATE TABLE "meeting_prefs" (
	"person_id" uuid PRIMARY KEY NOT NULL,
	"digest" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "ends_at" timestamp with time zone;--> statement-breakpoint
UPDATE "agendas" SET "ends_at" = "meeting_at" + interval '60 minutes';--> statement-breakpoint
ALTER TABLE "agendas" ALTER COLUMN "ends_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "location" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "online_url" text;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "description" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "extra_points" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "general_notes" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "state" text DEFAULT 'scheduled' NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "visibility" text DEFAULT 'staff' NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "reminder_minutes" integer[] DEFAULT '{15}'::int[] NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "sequence" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "ics" text;--> statement-breakpoint
ALTER TABLE "meeting_attendees" ADD CONSTRAINT "meeting_attendees_agenda_id_agendas_id_fk" FOREIGN KEY ("agenda_id") REFERENCES "public"."agendas"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_attendees" ADD CONSTRAINT "meeting_attendees_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_prefs" ADD CONSTRAINT "meeting_prefs_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "meeting_attendees" ("agenda_id", "person_id", "role", "response", "responded_at")
SELECT a."id", a."chair_id", 'chair', 'accepted', a."created_at" FROM "agendas" a
WHERE a."chair_id" IS NOT NULL AND EXISTS (SELECT 1 FROM "people" p WHERE p."id" = a."chair_id");--> statement-breakpoint
INSERT INTO "meeting_attendees" ("agenda_id", "person_id", "role", "response")
SELECT DISTINCT a."id", x."person_id", 'required', 'pending' FROM "agendas" a
CROSS JOIN LATERAL unnest(a."attendee_ids") AS x("person_id")
WHERE x."person_id" IS DISTINCT FROM a."chair_id" AND EXISTS (SELECT 1 FROM "people" p WHERE p."id" = x."person_id")
ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "agendas" SET "state" = 'held' WHERE "ends_at" < now();--> statement-breakpoint
CREATE INDEX "meeting_attendees_person_idx" ON "meeting_attendees" USING btree ("person_id");--> statement-breakpoint
ALTER TABLE "agendas" ADD CONSTRAINT "agendas_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agendas_meeting_at_idx" ON "agendas" USING btree ("meeting_at");--> statement-breakpoint
CREATE INDEX "agendas_project_idx" ON "agendas" USING btree ("project_id","meeting_at");--> statement-breakpoint
ALTER TABLE "agendas" ADD CONSTRAINT "agendas_state_check" CHECK ("agendas"."state" in ('scheduled', 'cancelled', 'held'));--> statement-breakpoint
ALTER TABLE "agendas" ADD CONSTRAINT "agendas_visibility_check" CHECK ("agendas"."visibility" in ('staff', 'private'));--> statement-breakpoint
ALTER TABLE "agendas" ADD CONSTRAINT "agendas_ends_after_start" CHECK ("agendas"."ends_at" > "agendas"."meeting_at");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator', 'action', 'timesheet', 'meeting'));