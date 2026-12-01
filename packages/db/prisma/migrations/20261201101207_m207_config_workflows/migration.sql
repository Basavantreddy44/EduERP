
-- AlterTable

-- AlterTable

-- CreateTable
CREATE TABLE "approval_type_settings" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "entity_type" VARCHAR(40) NOT NULL,
    "without_rule" VARCHAR(10) NOT NULL DEFAULT 'PROCEED',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "approval_type_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admission_steps" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "campus_id" UUID,
    "name" VARCHAR(80) NOT NULL,
    "kind" VARCHAR(20) NOT NULL DEFAULT 'OTHER',
    "program_level_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "max_score" DECIMAL(6,2),
    "pass_score" DECIMAL(6,2),
    "is_required" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" SMALLINT NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "admission_steps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admission_step_results" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "step_id" UUID NOT NULL,
    "result" VARCHAR(12) NOT NULL,
    "score" DECIMAL(6,2),
    "held_on" DATE NOT NULL,
    "remarks" VARCHAR(300),
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recorded_by" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_by" UUID,

    CONSTRAINT "admission_step_results_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "approval_type_settings_tenant_id_entity_type_key" ON "approval_type_settings"("tenant_id", "entity_type");

-- CreateIndex
CREATE INDEX "admission_steps_tenant_id_is_active_idx" ON "admission_steps"("tenant_id", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "admission_steps_tenant_id_id_key" ON "admission_steps"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "admission_step_results_tenant_id_application_id_step_id_key" ON "admission_step_results"("tenant_id", "application_id", "step_id");

-- AddForeignKey
ALTER TABLE "admission_step_results" ADD CONSTRAINT "admission_step_results_tenant_id_application_id_fkey" FOREIGN KEY ("tenant_id", "application_id") REFERENCES "admission_applications"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_step_results" ADD CONSTRAINT "admission_step_results_tenant_id_step_id_fkey" FOREIGN KEY ("tenant_id", "step_id") REFERENCES "admission_steps"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- =====================================================================
-- Hand-written section (not expressible in schema.prisma). Review on every change.
-- =====================================================================

-- ───────────── Hand-written section (Phase 23A configurable workflows) ─────────────
ALTER TABLE "admission_steps" ADD CONSTRAINT admission_steps_campus_fkey FOREIGN KEY ("tenant_id", "campus_id") REFERENCES "campuses"("tenant_id", "id") ON DELETE RESTRICT;

ALTER TABLE "approval_type_settings" ADD CONSTRAINT approval_type_settings_chk CHECK (without_rule IN ('PROCEED','WAIT'));
ALTER TABLE "admission_steps" ALTER COLUMN "program_level_ids" SET NOT NULL;
ALTER TABLE "admission_steps" ADD CONSTRAINT admission_steps_chk CHECK (
  kind IN ('TEST','INTERVIEW','DOCUMENTS','OTHER')
  AND (max_score IS NULL OR max_score > 0)
  AND (pass_score IS NULL OR (max_score IS NOT NULL AND pass_score >= 0 AND pass_score <= max_score)));
ALTER TABLE "admission_step_results" ADD CONSTRAINT admission_step_results_chk CHECK (
  result IN ('PASSED','NOT_PASSED','ABSENT') AND (score IS NULL OR score >= 0) AND (result <> 'ABSENT' OR score IS NULL));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['approval_type_settings','admission_steps','admission_step_results'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- Steps are switched off, never deleted; results are corrected, never deleted.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'eduerp_app') THEN
    REVOKE DELETE, TRUNCATE ON "admission_steps", "admission_step_results" FROM eduerp_app;
  END IF;
END $$;
