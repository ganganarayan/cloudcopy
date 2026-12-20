CREATE TABLE "account_index" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"root_id" text,
	"cursor" text,
	"gen" integer DEFAULT 0 NOT NULL,
	"finished_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "cloud_nodes" (
	"account_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"parent_id" text,
	"name" text NOT NULL,
	"is_folder" boolean NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"file_count" integer DEFAULT 0 NOT NULL,
	"modified" timestamp with time zone,
	"unavailable" text,
	"gen" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "cloud_nodes_account_id_node_id_pk" PRIMARY KEY("account_id","node_id")
);
--> statement-breakpoint
CREATE TABLE "trash_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"parent_id" text,
	"name" text NOT NULL,
	"path" text NOT NULL,
	"is_folder" boolean NOT NULL,
	"size_bytes" bigint NOT NULL,
	"file_count" integer NOT NULL,
	"state" text DEFAULT 'trashed' NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"purge_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_index" ADD CONSTRAINT "account_index_account_id_provider_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."provider_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_nodes" ADD CONSTRAINT "cloud_nodes_account_id_provider_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."provider_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trash_items" ADD CONSTRAINT "trash_items_account_id_provider_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."provider_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trash_items" ADD CONSTRAINT "trash_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_cn_parent" ON "cloud_nodes" USING btree ("account_id","parent_id");--> statement-breakpoint
CREATE INDEX "idx_cn_name" ON "cloud_nodes" USING btree ("account_id",lower("name"));--> statement-breakpoint
CREATE INDEX "idx_trash_user" ON "trash_items" USING btree ("user_id","state");--> statement-breakpoint
CREATE INDEX "idx_trash_due" ON "trash_items" USING btree ("state","purge_at");