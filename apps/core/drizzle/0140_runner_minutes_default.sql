ALTER TABLE "department_settings" ADD COLUMN "project_runner_minutes" integer DEFAULT 3000 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "runner_minutes_follow_default" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- 1.122.3: 600 was the old default (typed by hand looks the same: no release audited it): those projects follow the new one.
-- Any other number, and null (no limit), stay the project's own.
UPDATE "projects" SET "runner_minutes_follow_default" = false WHERE "runner_minutes_budget" IS DISTINCT FROM 600;
