ALTER TABLE "attachments" DROP CONSTRAINT "attachments_role_check";--> statement-breakpoint
ALTER TABLE "project_repos" ADD COLUMN "dev_profile" jsonb;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "send_back" jsonb;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_role_check" CHECK ("attachments"."role" in ('screenshot', 'screenshot_full', 'video', 'buffer', 'console', 'network', 'evidence'));