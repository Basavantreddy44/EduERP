import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@eduerp/db';
import { AdmissionStepInput, PERMISSIONS, StepResultInput, UpdateAdmissionStepInput } from '@eduerp/shared';
import { Db, Tx } from '../../common/prisma.service';
import { AuditService } from '../../common/audit.service';
import { AuthContext, canAccessCampus, scopeFor } from '../../common/auth-context';
import { AppError, Conflict, Forbidden, NotFound } from '../../common/problem';
import type { ClientInfo } from '../../common/decorators';
import { day } from '../students/student-records';

const num = (d: Prisma.Decimal | null) => (d === null ? null : Number(d));
/** Applications whose step results can still be recorded. */
const OPEN = ['SUBMITTED', 'UNDER_REVIEW', 'WAITLISTED'];

type StepRow = { id: string; name: string; kind: string; campusId: string | null; programLevelIds: string[]; maxScore: Prisma.Decimal | null; passScore: Prisma.Decimal | null; isRequired: boolean; sortOrder: number; isActive: boolean };
const STEP_SELECT = { id: true, name: true, kind: true, campusId: true, programLevelIds: true, maxScore: true, passScore: true, isRequired: true, sortOrder: true, isActive: true } as const;
const view = (s: StepRow) => ({ ...s, maxScore: num(s.maxScore), passScore: num(s.passScore) });

/** The active steps that apply to an application: its campus (or every campus) and its class (or every class). */
export async function stepsFor(tx: Tx, a: { campusId: string; programLevelId: string }) {
  const rows = await tx.admissionStep.findMany({
    where: { isActive: true, OR: [{ campusId: null }, { campusId: a.campusId }] },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: STEP_SELECT,
  });
  return rows.filter((s) => !s.programLevelIds.length || s.programLevelIds.includes(a.programLevelId));
}

/** Required steps of an application that are not passed yet (names), for the approval check. */
export async function requiredNotPassed(tx: Tx, a: { id: string; campusId: string; programLevelId: string }) {
  const steps = (await stepsFor(tx, a)).filter((s) => s.isRequired);
  if (!steps.length) return [];
  const passed = new Set((await tx.admissionStepResult.findMany({ where: { applicationId: a.id, result: 'PASSED' }, select: { stepId: true } })).map((r) => r.stepId));
  return steps.filter((s) => !passed.has(s.id)).map((s) => s.name);
}

/**
 * Admission steps (Phase 23A): each school's own steps (entrance test, interview, document check …)
 * and the result of each step per application. A required step must be passed before approval.
 */
@Injectable()
export class AdmissionStepsService {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  private ctx(auth: AuthContext) {
    return { tenantId: auth.tenantId, userId: auth.userId };
  }

  /** Steps the user can see: every-campus steps and those of their campuses. */
  list(auth: AuthContext) {
    const scope = scopeFor(auth, PERMISSIONS.ADM_APPLICATION_MANAGE)!;
    return this.db.run(this.ctx(auth), async (tx) => {
      const rows = await tx.admissionStep.findMany({ orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }], select: { ...STEP_SELECT, _count: { select: { results: true } } } });
      return rows.filter((s) => s.campusId === null || canAccessCampus(scope, s.campusId)).map(({ _count, ...s }) => ({ ...view(s), resultCount: _count.results }));
    });
  }

  /** Campus and classes must be real and within the user's reach; an every-campus step needs institution-wide access. */
  private async checkPlace(tx: Tx, auth: AuthContext, campusId: string | null, levelIds: string[]) {
    const scope = scopeFor(auth, PERMISSIONS.ADM_APPLICATION_DECIDE)!;
    if (campusId ? !canAccessCampus(scope, campusId) : !scope.all) {
      if (campusId) throw NotFound('Campus');
      throw Forbidden('scope-insufficient', 'Only institution-wide users can set steps for every campus');
    }
    if (campusId && !(await tx.campus.findUnique({ where: { id: campusId }, select: { id: true } }))) throw NotFound('Campus');
    if (levelIds.length) {
      const levels = await tx.programLevel.findMany({ where: { id: { in: levelIds } }, select: { id: true, program: { select: { campusId: true } } } });
      if (levels.length !== new Set(levelIds).size) throw NotFound('Class');
      if (campusId && levels.some((l) => l.program.campusId !== campusId)) {
        throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation-failed', 'Some classes are not in the chosen campus', [{ field: 'programLevelIds', message: 'Choose classes of the chosen campus' }]);
      }
      if (!campusId && !scope.all && levels.some((l) => !canAccessCampus(scope, l.program.campusId))) throw NotFound('Class');
    }
  }

  async create(input: AdmissionStepInput, auth: AuthContext, client: ClientInfo) {
    return this.db.run(this.ctx(auth), async (tx) => {
      const campusId = input.campusId ?? null;
      await this.checkPlace(tx, auth, campusId, input.programLevelIds);
      const s = await tx.admissionStep.create({
        data: {
          tenantId: auth.tenantId!, campusId, name: input.name, kind: input.kind, programLevelIds: [...new Set(input.programLevelIds)],
          maxScore: input.maxScore ?? null, passScore: input.passScore ?? null, isRequired: input.isRequired, sortOrder: input.sortOrder, createdBy: auth.userId,
        },
        select: STEP_SELECT,
      });
      await this.audit.log(tx, { tenantId: auth.tenantId!, userId: auth.userId, campusId, action: 'CREATE', entityType: 'ADMISSION_STEP', entityId: s.id, newValues: view(s) }, client);
      return view(s);
    });
  }

  async update(id: string, input: UpdateAdmissionStepInput, auth: AuthContext, client: ClientInfo) {
    return this.db.run(this.ctx(auth), async (tx) => {
      const before = await tx.admissionStep.findUnique({ where: { id }, select: STEP_SELECT });
      if (!before) throw NotFound('Admission step');
      await this.checkPlace(tx, auth, before.campusId, []);
      const campusId = input.campusId === undefined ? before.campusId : input.campusId;
      const levels = input.programLevelIds ?? before.programLevelIds;
      if (input.campusId !== undefined || input.programLevelIds) await this.checkPlace(tx, auth, campusId, levels);
      const maxScore = input.maxScore === undefined ? num(before.maxScore) : input.maxScore;
      const passScore = input.passScore === undefined ? num(before.passScore) : input.passScore;
      if (passScore != null && (maxScore == null || passScore > maxScore)) {
        throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation-failed', 'Some fields are invalid', [{ field: 'passScore', message: 'The pass mark needs a maximum score and cannot be above it' }]);
      }
      const s = await tx.admissionStep.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}), ...(input.kind !== undefined ? { kind: input.kind } : {}),
          campusId, programLevelIds: [...new Set(levels)], maxScore, passScore,
          ...(input.isRequired !== undefined ? { isRequired: input.isRequired } : {}), ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}), updatedBy: auth.userId,
        },
        select: STEP_SELECT,
      });
      await this.audit.log(tx, { tenantId: auth.tenantId!, userId: auth.userId, campusId: s.campusId, action: 'UPDATE', entityType: 'ADMISSION_STEP', entityId: id, oldValues: view(before), newValues: view(s) }, client);
      return view(s);
    });
  }

  /** The steps of one application with their results, for the application page. */
  async forApplication(tx: Tx, a: { id: string; campusId: string; programLevelId: string }) {
    const [steps, results] = await Promise.all([
      stepsFor(tx, a),
      tx.admissionStepResult.findMany({ where: { applicationId: a.id }, select: { stepId: true, result: true, score: true, heldOn: true, remarks: true, recordedAt: true, updatedAt: true } }),
    ]);
    // A result of a step that was switched off later still shows.
    const extra = results.filter((r) => !steps.some((s) => s.id === r.stepId)).map((r) => r.stepId);
    const old = extra.length ? await tx.admissionStep.findMany({ where: { id: { in: extra } }, select: STEP_SELECT }) : [];
    return [...steps, ...old].map((s) => {
      const r = results.find((x) => x.stepId === s.id);
      return { step: view(s), result: r ? { result: r.result, score: num(r.score), heldOn: r.heldOn.toISOString().slice(0, 10), remarks: r.remarks, recordedAt: r.recordedAt, updatedAt: r.updatedAt } : null };
    });
  }

  /**
   * Records (or corrects) one step's result. With a pass mark the result follows the score; the first
   * result moves a new application to "Under review".
   */
  async record(applicationId: string, stepId: string, input: StepResultInput, auth: AuthContext, client: ClientInfo) {
    const scope = scopeFor(auth, PERMISSIONS.ADM_APPLICATION_MANAGE)!;
    return this.db.run(this.ctx(auth), async (tx) => {
      const a = await tx.admissionApplication.findUnique({ where: { id: applicationId }, select: { id: true, tenantId: true, campusId: true, programLevelId: true, status: true } });
      if (!a || !canAccessCampus(scope, a.campusId)) throw NotFound('Application');
      if (!OPEN.includes(a.status)) throw Conflict('application-locked', 'Step results can only be recorded before the application is decided');
      const step = (await stepsFor(tx, a)).find((s) => s.id === stepId);
      if (!step) throw NotFound('Admission step');
      const max = num(step.maxScore);
      const pass = num(step.passScore);
      const score = input.result === 'ABSENT' ? null : input.score ?? null;
      const bad = (field: string, message: string) => new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation-failed', message, [{ field, message }]);
      if (max === null && score !== null) throw bad('score', 'This step has no score');
      if (max !== null && input.result !== 'ABSENT' && score === null) throw bad('score', `Enter the score out of ${max}`);
      if (max !== null && score !== null && score > max) throw bad('score', `The score cannot be more than ${max}`);
      const result = input.result === 'ABSENT' ? 'ABSENT' : pass !== null && score !== null ? (score >= pass ? 'PASSED' : 'NOT_PASSED') : input.result;
      const before = await tx.admissionStepResult.findUnique({ where: { tenantId_applicationId_stepId: { tenantId: a.tenantId, applicationId, stepId } } });
      const data = { result, score, heldOn: day(input.heldOn), remarks: input.remarks ?? null };
      const row = before
        ? await tx.admissionStepResult.update({ where: { id: before.id }, data: { ...data, updatedBy: auth.userId } })
        : await tx.admissionStepResult.create({ data: { ...data, tenantId: a.tenantId, applicationId, stepId, recordedBy: auth.userId } });
      if (a.status === 'SUBMITTED') await tx.admissionApplication.update({ where: { id: a.id }, data: { status: 'UNDER_REVIEW', updatedBy: auth.userId } });
      await this.audit.log(tx, {
        tenantId: a.tenantId, userId: auth.userId, campusId: a.campusId, action: before ? 'UPDATE' : 'CREATE', entityType: 'ADMISSION_STEP_RESULT', entityId: row.id,
        oldValues: before ? { result: before.result, score: num(before.score), heldOn: before.heldOn, remarks: before.remarks } : undefined,
        newValues: { application: applicationId, step: step.name, result, score, heldOn: input.heldOn, remarks: data.remarks },
      }, client);
      return { stepId, result, score, heldOn: input.heldOn, remarks: data.remarks, status: a.status === 'SUBMITTED' ? 'UNDER_REVIEW' : a.status };
    });
  }
}
