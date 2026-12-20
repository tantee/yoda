ALTER TABLE "projects" ADD COLUMN "owner_unit_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_unit_id_org_units_id_fk" FOREIGN KEY ("owner_unit_id") REFERENCES "public"."org_units"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "projects_owner_unit_idx" ON "projects" USING btree ("owner_unit_id");--> statement-breakpoint
-- backfill: a project whose PMs all have an active staff record in one open unit belongs to it; any other project
-- stays empty (its PMs and admins see a hint to set it). Nothing is filled while the staff module is off (HR's data).
-- test/project-owner-unit.test.ts runs it again.
UPDATE "projects" AS p SET "owner_unit_id" = x.unit_id
FROM (
  SELECT pm.project_id, (array_agg(sp.org_unit_id))[1] AS unit_id
  FROM "project_members" pm
  LEFT JOIN "staff_profiles" sp ON sp.person_id = pm.person_id AND sp.employment = 'active'
  WHERE 'PM' = ANY (pm.roles)
  GROUP BY pm.project_id
  HAVING count(*) = count(sp.org_unit_id) AND count(DISTINCT sp.org_unit_id) = 1
) AS x
JOIN "org_units" u ON u.id = x.unit_id AND u.active_to IS NULL
WHERE p.id = x.project_id AND p.owner_unit_id IS NULL
  AND EXISTS (SELECT 1 FROM "department_settings" ds WHERE ds.id = 1 AND ds.staff_module);
