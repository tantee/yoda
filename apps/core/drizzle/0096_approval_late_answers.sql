ALTER TABLE "tasks" ADD COLUMN "parked_approval_id" uuid;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD COLUMN "late_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD COLUMN "used_by_id" uuid;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD COLUMN "awaited_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD COLUMN "await_why" text;