CREATE TABLE "run_session_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"tool" text,
	"ok" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_session_events_kind_check" CHECK ("run_session_events"."kind" in ('text', 'tool_call', 'tool_result', 'error', 'result', 'note'))
);
--> statement-breakpoint
ALTER TABLE "run_session_events" ADD CONSTRAINT "run_session_events_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "run_session_events_run_seq" ON "run_session_events" USING btree ("run_id","seq");