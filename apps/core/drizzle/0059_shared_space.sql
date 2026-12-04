ALTER TABLE "project_members" DROP CONSTRAINT "project_members_roles_check";--> statement-breakpoint
ALTER TABLE "project_members" ADD COLUMN "auto_roles" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "kind" text DEFAULT 'project' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_one_shared_idx" ON "projects" USING btree ("kind") WHERE "projects"."kind" = 'shared';--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_roles_check" CHECK (cardinality("project_members"."roles") > 0 AND "project_members"."roles" <@ ARRAY['PM','BA','SA','DEV','QC','OPS','OWNER','MEMBER']::text[]);--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_kind_check" CHECK ("projects"."kind" in ('project', 'shared'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_shared_active_check" CHECK ("projects"."kind" <> 'shared' OR "projects"."status" = 'active');--> statement-breakpoint
-- The department's shared space (งานส่วนกลาง / Shared work, 1.43.0): work that belongs to no project. Core also
-- creates it at start-up when missing (src/projects/shared-space.ts keeps the same defaults).
INSERT INTO "projects" ("name", "description", "kind", "aliases", "autonomy", "workflow_settings")
SELECT 'งานส่วนกลาง',
  'งานที่ไม่อยู่ในโครงการใด: งานทั่วไป ขอข้อมูล/รายงาน ศึกษา/สืบค้น เอกสาร/การประชุม และขอสิทธิ์ ย้ายเข้าโครงการได้ภายหลัง',
  'shared', ARRAY['Shared work', 'ส่วนกลาง'], 'propose',
  '{"disabled":["bug-fix","new-feature","quick-change","release","software-change"],"defaults":{"bug":"quick-task","small-change":"quick-task","change":"quick-task","feature":"quick-task"}}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM "projects" WHERE "kind" = 'shared');--> statement-breakpoint
-- Every staff member belongs to it; administrators are its coordinators (PM) by default.
INSERT INTO "project_members" ("project_id", "person_id", "roles", "auto_roles")
SELECT p."id", x."id", CASE WHEN x."is_admin" THEN ARRAY['PM'] ELSE ARRAY['MEMBER'] END, true
FROM "projects" p, "people" x
WHERE p."kind" = 'shared' AND (x."is_admin" OR coalesce(x."staff_override", x."last_seen_staff"))
ON CONFLICT DO NOTHING;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "yoda_keep_shared_space"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD."kind" = 'shared' THEN
    RAISE EXCEPTION 'the shared space cannot be deleted';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."kind" IS DISTINCT FROM NEW."kind" THEN
    RAISE EXCEPTION 'a project''s kind cannot change';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;--> statement-breakpoint
CREATE TRIGGER "projects_keep_shared" BEFORE DELETE OR UPDATE OF "kind" ON "projects"
FOR EACH ROW EXECUTE FUNCTION "yoda_keep_shared_space"();
