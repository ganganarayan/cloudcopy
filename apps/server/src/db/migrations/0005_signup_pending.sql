ALTER TABLE "users" DROP CONSTRAINT "ck_users_status";--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "ck_users_status" CHECK ("users"."status" IN ('active','pending','disabled'));