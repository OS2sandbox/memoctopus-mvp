-- The name and change_note CHECKs are plain length bounds. The "at least N meaningful characters"
-- rule (whitespace and invisible characters do not count) is enforced by the app only
-- (src/lib/skabeloner/central-schemas.ts, change-note.ts); it is not mirrored in the database.
CREATE TABLE "audit_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	"event_type" text NOT NULL,
	"outcome" text NOT NULL,
	"actor_user_id" text,
	"actor_name" text,
	"actor_org_unit_uuid" uuid,
	"entity_type" text,
	"entity_id" text,
	"secondary_entity_type" text,
	"secondary_entity_id" text,
	"ip_address" text,
	"user_agent" text,
	"request_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"client_event_id" uuid,
	"client_occurred_at" timestamp with time zone,
	CONSTRAINT "audit_events_source_check" CHECK ("audit_events"."source" in ('server', 'client', 'system')),
	CONSTRAINT "audit_events_outcome_check" CHECK ("audit_events"."outcome" in ('success', 'denied', 'error'))
);
--> statement-breakpoint
CREATE TABLE "central_template_principal_targets" (
	"template_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"identifier" text NOT NULL,
	CONSTRAINT "central_template_principal_targets_template_id_kind_identifier_pk" PRIMARY KEY("template_id","kind","identifier")
);
--> statement-breakpoint
CREATE TABLE "central_template_targets" (
	"template_id" uuid NOT NULL,
	"org_unit_uuid" uuid NOT NULL,
	"include_descendants" boolean DEFAULT true NOT NULL,
	CONSTRAINT "central_template_targets_template_id_org_unit_uuid_pk" PRIMARY KEY("template_id","org_unit_uuid")
);
--> statement-breakpoint
CREATE TABLE "central_template_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"template_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"change_type" text NOT NULL,
	"change_note" text NOT NULL,
	"changed_by_user_id" text,
	"changed_by_name" text,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"content" jsonb NOT NULL,
	"targets" jsonb NOT NULL,
	"principal_targets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "central_template_versions_template_version_unique" UNIQUE("template_id","version"),
	CONSTRAINT "central_template_versions_version_check" CHECK ("central_template_versions"."version" >= 1),
	CONSTRAINT "central_template_versions_change_type_check" CHECK ("central_template_versions"."change_type" in ('create', 'update', 'retarget', 'archive', 'restore')),
	CONSTRAINT "central_template_versions_change_note_check" CHECK (char_length("central_template_versions"."change_note") between 10 and 2000),
	CONSTRAINT "central_template_versions_principal_targets_check" CHECK (jsonb_typeof("central_template_versions"."principal_targets") = 'array')
);
--> statement-breakpoint
CREATE TABLE "central_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_by_user_id" text,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"prompt" text NOT NULL,
	"include_deltagere" boolean DEFAULT false NOT NULL,
	"include_beslutningspunkter" boolean DEFAULT false NOT NULL,
	"include_dagsorden" boolean DEFAULT false NOT NULL,
	"include_dato" boolean DEFAULT false NOT NULL,
	"allow_user_instruction" boolean DEFAULT false NOT NULL,
	"allow_toggle_overrides" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"current_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "central_templates_status_check" CHECK ("central_templates"."status" in ('active', 'archived')),
	CONSTRAINT "central_templates_name_check" CHECK (char_length("central_templates"."name") between 1 and 120),
	CONSTRAINT "central_templates_description_check" CHECK (char_length("central_templates"."description") <= 1000),
	CONSTRAINT "central_templates_prompt_check" CHECK (btrim("central_templates"."prompt") <> '' and char_length("central_templates"."prompt") <= 20000),
	CONSTRAINT "central_templates_version_check" CHECK ("central_templates"."current_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "directory_users" (
	"uuid" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ext_uuid" uuid,
	"ext_user_id" text,
	"name" text NOT NULL,
	"email" text,
	"disabled" boolean DEFAULT false NOT NULL,
	"app_user_id" text,
	"source" text NOT NULL,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "directory_users_ext_uuid_unique" UNIQUE("ext_uuid"),
	CONSTRAINT "directory_users_app_user_id_unique" UNIQUE("app_user_id"),
	CONSTRAINT "directory_users_source_check" CHECK ("source" in ('local', 'rollekatalog', 'claims'))
);
--> statement-breakpoint
CREATE TABLE "external_identities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"subject" text NOT NULL,
	"claims" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_identities_provider_subject_unique" UNIQUE("provider_id","subject")
);
--> statement-breakpoint
CREATE TABLE "external_roles" (
	"kind" text NOT NULL,
	"identifier" text NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_roles_kind_identifier_pk" PRIMARY KEY("kind","identifier"),
	CONSTRAINT "external_roles_kind_check" CHECK ("external_roles"."kind" in ('role', 'group')),
	CONSTRAINT "external_roles_source_check" CHECK ("external_roles"."source" in ('rollekatalog', 'config', 'claims')),
	CONSTRAINT "external_roles_identifier_check" CHECK (char_length("external_roles"."identifier") between 1 and 200),
	CONSTRAINT "external_roles_name_check" CHECK (char_length("external_roles"."name") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "org_unit_members" (
	"directory_user_uuid" uuid NOT NULL,
	"org_unit_uuid" uuid NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"title" text,
	CONSTRAINT "org_unit_members_directory_user_uuid_org_unit_uuid_pk" PRIMARY KEY("directory_user_uuid","org_unit_uuid")
);
--> statement-breakpoint
CREATE TABLE "org_units" (
	"uuid" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"parent_uuid" uuid,
	"source" text NOT NULL,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_units_source_check" CHECK ("source" in ('local', 'rollekatalog', 'claims'))
);
--> statement-breakpoint
CREATE TABLE "role_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"directory_user_uuid" uuid NOT NULL,
	"role_key" text NOT NULL,
	"scope_org_unit_uuid" uuid,
	"include_descendants" boolean DEFAULT true NOT NULL,
	"source" text NOT NULL,
	"start_date" timestamp with time zone,
	"stop_date" timestamp with time zone,
	"created_by_user_id" text,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_assignments_user_role_scope_source_unique" UNIQUE NULLS NOT DISTINCT("directory_user_uuid","role_key","scope_org_unit_uuid","source"),
	CONSTRAINT "role_assignments_source_check" CHECK ("source" in ('local', 'rollekatalog', 'claims')),
	CONSTRAINT "role_assignments_dates_check" CHECK ("role_assignments"."start_date" is null or "role_assignments"."stop_date" is null or "role_assignments"."stop_date" > "role_assignments"."start_date")
);
--> statement-breakpoint
CREATE TABLE "sync_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text NOT NULL,
	"counts" jsonb,
	"error_code" text,
	CONSTRAINT "sync_runs_status_check" CHECK ("sync_runs"."status" in ('running', 'success', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "system_flags" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_external_roles" (
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"identifier" text NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_external_roles_user_id_kind_identifier_pk" PRIMARY KEY("user_id","kind","identifier")
);
--> statement-breakpoint
ALTER TABLE "central_template_principal_targets" ADD CONSTRAINT "central_template_principal_targets_template_id_central_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."central_templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "central_template_principal_targets" ADD CONSTRAINT "central_template_principal_targets_role_fk" FOREIGN KEY ("kind","identifier") REFERENCES "public"."external_roles"("kind","identifier") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "central_template_targets" ADD CONSTRAINT "central_template_targets_template_id_central_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."central_templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "central_template_targets" ADD CONSTRAINT "central_template_targets_org_unit_uuid_org_units_uuid_fk" FOREIGN KEY ("org_unit_uuid") REFERENCES "public"."org_units"("uuid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "central_template_versions" ADD CONSTRAINT "central_template_versions_template_id_central_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."central_templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "directory_users" ADD CONSTRAINT "directory_users_app_user_id_users_id_fk" FOREIGN KEY ("app_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_identities" ADD CONSTRAINT "external_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_unit_members" ADD CONSTRAINT "org_unit_members_directory_user_uuid_directory_users_uuid_fk" FOREIGN KEY ("directory_user_uuid") REFERENCES "public"."directory_users"("uuid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_unit_members" ADD CONSTRAINT "org_unit_members_org_unit_uuid_org_units_uuid_fk" FOREIGN KEY ("org_unit_uuid") REFERENCES "public"."org_units"("uuid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_units" ADD CONSTRAINT "org_units_parent_uuid_org_units_uuid_fk" FOREIGN KEY ("parent_uuid") REFERENCES "public"."org_units"("uuid") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_directory_user_uuid_directory_users_uuid_fk" FOREIGN KEY ("directory_user_uuid") REFERENCES "public"."directory_users"("uuid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_scope_org_unit_uuid_org_units_uuid_fk" FOREIGN KEY ("scope_org_unit_uuid") REFERENCES "public"."org_units"("uuid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_external_roles" ADD CONSTRAINT "user_external_roles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_external_roles" ADD CONSTRAINT "user_external_roles_role_fk" FOREIGN KEY ("kind","identifier") REFERENCES "public"."external_roles"("kind","identifier") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_occurred_at_idx" ON "audit_events" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "audit_events_actor_idx" ON "audit_events" USING btree ("actor_user_id","id");--> statement-breakpoint
CREATE INDEX "audit_events_event_type_idx" ON "audit_events" USING btree ("event_type","id");--> statement-breakpoint
CREATE INDEX "audit_events_entity_id_idx" ON "audit_events" USING btree ("entity_id") WHERE "audit_events"."entity_id" is not null;--> statement-breakpoint
CREATE INDEX "audit_events_secondary_entity_id_idx" ON "audit_events" USING btree ("secondary_entity_id") WHERE "audit_events"."secondary_entity_id" is not null;--> statement-breakpoint
CREATE INDEX "audit_events_org_unit_idx" ON "audit_events" USING btree ("actor_org_unit_uuid","id");--> statement-breakpoint
CREATE UNIQUE INDEX "audit_events_client_event_unique" ON "audit_events" USING btree ("actor_user_id","client_event_id") WHERE "audit_events"."client_event_id" is not null;--> statement-breakpoint
CREATE INDEX "central_template_principal_targets_role_idx" ON "central_template_principal_targets" USING btree ("kind","identifier");--> statement-breakpoint
CREATE INDEX "central_template_targets_org_unit_idx" ON "central_template_targets" USING btree ("org_unit_uuid");--> statement-breakpoint
CREATE INDEX "central_templates_created_by_idx" ON "central_templates" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "directory_users_ext_user_id_lower_idx" ON "directory_users" USING btree (lower("ext_user_id"));--> statement-breakpoint
CREATE INDEX "directory_users_email_lower_idx" ON "directory_users" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "external_identities_user_id_idx" ON "external_identities" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "org_unit_members_org_unit_idx" ON "org_unit_members" USING btree ("org_unit_uuid");--> statement-breakpoint
CREATE INDEX "org_units_parent_uuid_idx" ON "org_units" USING btree ("parent_uuid");--> statement-breakpoint
CREATE INDEX "role_assignments_scope_idx" ON "role_assignments" USING btree ("scope_org_unit_uuid");--> statement-breakpoint
CREATE INDEX "user_external_roles_role_idx" ON "user_external_roles" USING btree ("kind","identifier");
--> statement-breakpoint
-- Hand-appended (drizzle-kit cannot express triggers). audit_events is append-only:
-- UPDATE and TRUNCATE are always refused; DELETE only inside a transaction that ran
-- set_config('audit.allow_prune', 'on', true), which only the retention pruner does.
-- This guards against bugs and casual misuse. It does NOT stop a database superuser
-- or the owning role from disabling the triggers or changing the setting on purpose.
CREATE FUNCTION "audit_events_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'DELETE' AND current_setting('audit.allow_prune', true) = 'on' THEN
		RETURN OLD;
	END IF;
	RAISE EXCEPTION 'audit_events is append-only: % is not allowed', TG_OP
		USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "audit_events_no_update_delete"
	BEFORE UPDATE OR DELETE ON "audit_events"
	FOR EACH ROW EXECUTE FUNCTION "audit_events_guard"();
--> statement-breakpoint
CREATE TRIGGER "audit_events_no_truncate"
	BEFORE TRUNCATE ON "audit_events"
	FOR EACH STATEMENT EXECUTE FUNCTION "audit_events_guard"();
--> statement-breakpoint
-- Hand-appended (drizzle-kit cannot express triggers). central_template_versions is the
-- changelog and is append-only: UPDATE, DELETE and TRUNCATE are always refused, with no
-- prune bypass. Templates are archived, never deleted, so no legitimate path needs more.
-- Like audit_events this guards against bugs and casual misuse; it does NOT stop a
-- database superuser or the owning role from dropping the triggers on purpose.
CREATE FUNCTION "central_template_versions_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'central_template_versions is append-only: % is not allowed', TG_OP
		USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "central_template_versions_no_update_delete"
	BEFORE UPDATE OR DELETE ON "central_template_versions"
	FOR EACH ROW EXECUTE FUNCTION "central_template_versions_guard"();
--> statement-breakpoint
CREATE TRIGGER "central_template_versions_no_truncate"
	BEFORE TRUNCATE ON "central_template_versions"
	FOR EACH STATEMENT EXECUTE FUNCTION "central_template_versions_guard"();
