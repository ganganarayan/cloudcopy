ALTER TABLE "job_files" ADD COLUMN "dest_dirs" jsonb;--> statement-breakpoint
ALTER TABLE "job_files" ADD COLUMN "dest_name" text;--> statement-breakpoint
ALTER TABLE "job_files" ADD COLUMN "replaces" jsonb;