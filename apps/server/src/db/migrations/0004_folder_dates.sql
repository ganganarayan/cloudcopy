CREATE TABLE "job_folders" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"dirs" jsonb NOT NULL,
	"modified" timestamp with time zone NOT NULL,
	"dated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "job_folders" ADD CONSTRAINT "job_folders_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_jfo_job" ON "job_folders" USING btree ("job_id");