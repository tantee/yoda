CREATE TABLE "task_teammates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"role" text DEFAULT 'editor' NOT NULL,
	"added_by" uuid,
	"note" text,
	"kept_until" timestamp with time zone,
	"seen_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	"removed_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_teammates_role_check" CHECK ("task_teammates"."role" in ('editor'))
);
--> statement-breakpoint
CREATE TABLE "task_teams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"step_key" text NOT NULL,
	"template_task_key" text NOT NULL,
	"owner_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_teams_slot" UNIQUE("work_item_id","template_task_key")
);
--> statement-breakpoint
ALTER TABLE "task_teammates" ADD CONSTRAINT "task_teammates_team_id_task_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."task_teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_teammates" ADD CONSTRAINT "task_teammates_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_teammates" ADD CONSTRAINT "task_teammates_added_by_people_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_teammates" ADD CONSTRAINT "task_teammates_removed_by_people_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_teams" ADD CONSTRAINT "task_teams_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_teams" ADD CONSTRAINT "task_teams_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_teams" ADD CONSTRAINT "task_teams_owner_id_people_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "task_teammates_one_active" ON "task_teammates" USING btree ("team_id","person_id") WHERE "task_teammates"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "task_teammates_person_idx" ON "task_teammates" USING btree ("person_id") WHERE "task_teammates"."removed_at" is null;--> statement-breakpoint
-- 1.106.0: the workspace teammates of 1.98.0 move onto the task the workspace is bound to (its template task, every
-- attempt), with the owner last seen; removed rows too, as history. Two workspaces on one task merge their teams.
DO $$
DECLARE dropped integer;
BEGIN
  -- Security review of #212, L3: members of a workspace bound to no task (its task was deleted) have no slot to move
  -- to; they are dropped with workspace_members (they lose access, nothing is gained). The count goes to the log.
  SELECT count(*) INTO dropped FROM "workspace_members" m JOIN "workspaces" w ON w."id" = m."workspace_id" WHERE w."task_id" IS NULL;
  IF dropped > 0 THEN
    RAISE NOTICE '0114_task_teammates: % workspace teammate row(s) of workspaces bound to no task are not carried over', dropped;
  END IF;
END $$;--> statement-breakpoint
INSERT INTO "task_teams" ("project_id", "work_item_id", "step_key", "template_task_key", "owner_id")
SELECT DISTINCT ON (t."work_item_id", t."template_task_key") t."project_id", t."work_item_id", t."step_key", t."template_task_key", w."owner_id"
FROM "workspaces" w JOIN "tasks" t ON t."id" = w."task_id"
ORDER BY t."work_item_id", t."template_task_key", (w."owner_id" IS NULL), w."updated_at" DESC
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "task_teammates" ("team_id", "person_id", "role", "added_by", "note", "kept_until", "removed_at", "removed_by", "removed_reason", "created_at", "updated_at")
SELECT tt."id", m."person_id", m."role", m."added_by", m."note", m."kept_until", m."removed_at", m."removed_by", m."removed_reason", m."created_at", m."updated_at"
FROM "workspace_members" m
JOIN "workspaces" w ON w."id" = m."workspace_id"
JOIN "tasks" t ON t."id" = w."task_id"
JOIN "task_teams" tt ON tt."work_item_id" = t."work_item_id" AND tt."template_task_key" = t."template_task_key"
ORDER BY m."removed_at" NULLS FIRST, m."created_at"
ON CONFLICT DO NOTHING;--> statement-breakpoint
ALTER TABLE "workspace_members" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "workspace_members" CASCADE;--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT "workspaces_owner_id_people_id_fk";
--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN "owner_id";
