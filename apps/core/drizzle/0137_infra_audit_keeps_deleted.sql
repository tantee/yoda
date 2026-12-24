ALTER TABLE "infra_ssh_jobs" DROP CONSTRAINT "infra_ssh_jobs_kind_check";--> statement-breakpoint
ALTER TABLE "infra_audit" DROP CONSTRAINT "infra_audit_asset_id_infra_assets_id_fk";
--> statement-breakpoint
ALTER TABLE "infra_ssh_jobs" ADD CONSTRAINT "infra_ssh_jobs_kind_check" CHECK ("infra_ssh_jobs"."kind" in ('generate_key', 'scan_host_key', 'facts', 'reseal', 'test_login', 'ops_check', 'ops_run', 'bootstrap', 'remove_ops'));