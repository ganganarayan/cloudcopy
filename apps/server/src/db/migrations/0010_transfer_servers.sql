CREATE TABLE "transfer_servers" (
	"kind" text PRIMARY KEY NOT NULL,
	"commit" text,
	"last_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "server" text DEFAULT 'google' NOT NULL;