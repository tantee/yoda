ALTER TABLE "merge_requests" ADD COLUMN "pipeline_sha" text;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "pipeline_sha_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "pipeline_checked_at" timestamp with time zone;