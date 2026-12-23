CREATE TABLE "upload_usage" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"bytes" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_upload_usage_account_at" ON "upload_usage" USING btree ("account_id","at");
--> statement-breakpoint
-- What already went in during the last 24 hours, so the rolling cap is right from the start.
INSERT INTO "upload_usage" ("account_id", "at", "bytes")
SELECT j.dest_account_id, date_trunc('minute', f.finished_at), sum(f.size_bytes)
FROM "job_files" f JOIN "jobs" j ON j.id = f.job_id
WHERE f.state = 'completed' AND f.finished_at > now() - interval '24 hours'
GROUP BY 1, 2;
