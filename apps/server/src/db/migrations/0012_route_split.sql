ALTER TABLE "job_files" ADD COLUMN "carried_by" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "planner" text;--> statement-breakpoint
CREATE INDEX "idx_jf_claim_size" ON "job_files" USING btree ("job_id","size_bytes") WHERE "job_files"."state" = 'pending' AND "job_files"."paused" = false;