/**
 * Phase 23A configurable workflows and templates: AC132 approval workflows (screen API, "when no
 * approver is set" per type, the money types always wait); AC133 message templates (the school's own
 * wording, placeholders checked, reset, the parent emails follow their templates and the school's
 * language); AC134 admission steps (required steps block approval, results follow the pass mark,
 * audited); AC135 platform support for school administrators (password link, email change rules).
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { IMPORT_TYPES, PERMISSIONS } from '@eduerp/shared';
import { API, PLATFORM_ADMIN, addMember, auth, createRole, createTenant, login, ownerDb, startApp, Session } from './helpers';

let app: INestApplication;
let platform: Session;
let A: Awaited<ReturnType<typeof createTenant>>;
let clerk: Session;
let campus: string;
let year: string;
let class1: string;
let class2: string;
const ids: Record<string, string> = {};
const http = () => request(app.getHttpServer());
const post = (path: string, body: unknown, s: Session = A.session) => http().post(`${API}${path}`).set(auth(s)).send(body as object);
const put = (path: string, body: unknown, s: Session = A.session) => http().put(`${API}${path}`).set(auth(s)).send(body as object);
const patch = (path: string, body: unknown, s: Session = A.session) => http().patch(`${API}${path}`).set(auth(s)).send(body as object);
const get = (path: string, s: Session = A.session) => http().get(`${API}${path}`).set(auth(s));

async function audits(entityType: string) {
  const db = ownerDb();
  const rows = await db.auditLog.findMany({ where: { tenantId: A.tenantId, entityType }, orderBy: { createdAt: 'asc' } });
  await db.$disconnect();
  return rows;
}
/** The last parent email recorded for a student (subject and body as queued for sending). */
async function lastParentEmail(eventCode: string) {
  const db = ownerDb();
  const n = await db.notification.findFirst({ where: { tenantId: A.tenantId, eventCode }, orderBy: { createdAt: 'desc' }, select: { id: true } });
  const d = n ? await db.notificationDelivery.findFirst({ where: { notificationId: n.id }, select: { id: true } }) : null;
  const ev = d ? await db.outboxEvent.findFirst({ where: { aggregateId: d.id, eventType: 'notification.email' } }) : null;
  await db.$disconnect();
  return ev?.payload as { subject: string; body: string } | undefined;
}

beforeAll(async () => {
  app = await startApp();
  platform = await login(app, PLATFORM_ADMIN.email, PLATFORM_ADMIN.password);
  A = await createTenant(app, platform, 'Config');
  campus = (await post('/campuses', { code: 'MAIN', name: 'Main School', campusType: 'SCHOOL' })).body.id;
  year = (await post('/academic-years', { name: '2026-27', startDate: '2026-06-01', endDate: '2027-03-31', makeCurrent: true })).body.id;
  const sbs = await post('/programs', { campusId: campus, name: 'State Board School', code: 'SBS', programType: 'SCHOOL', levelLabel: 'Class', durationLevels: 10 });
  class1 = sbs.body.levels[0].id;
  class2 = sbs.body.levels[1].id;
  await post('/sections', { academicYearId: year, programLevelId: class1, names: ['A'], capacity: 40 });
  await createRole(A.tenantId, 'CLERK', [PERMISSIONS.ADM_APPLICATION_MANAGE, PERMISSIONS.ADM_ENQUIRY_MANAGE]);
  const c = await addMember(app, A.session, { label: 'Clerk', roleCode: 'CLERK' });
  clerk = c.session;
  ids.clerkUser = c.userId;
  ids.clerkEmail = c.email;
}, 180_000);
afterAll(() => app?.close());

describe('AC132 approval workflows', () => {
  it('lists every type with its rules; the money types always wait', async () => {
    const w = (await get('/approvals/workflows')).body;
    const types = w.types.map((t: { entityType: string }) => t.entityType);
    expect(types).toContain('LEAVE');
    expect(types).not.toContain('OUTPASS');
    expect(types).not.toContain('TEST');
    expect(w.types.find((t: { entityType: string }) => t.entityType === 'CONCESSION')).toMatchObject({ alwaysWait: true, withoutRule: 'WAIT', hasAmount: true, rules: [] });
    expect(w.types.find((t: { entityType: string }) => t.entityType === 'DEPT_REQUEST')).toMatchObject({ alwaysWait: false, withoutRule: 'PROCEED', hasAmount: false });
    expect(w.roles.some((r: { code: string }) => r.code === 'INSTITUTION_ADMIN')).toBe(true);
    expect(w.canSetInstitution).toBe(true);
    ids.adminRole = w.roles.find((r: { code: string }) => r.code === 'INSTITUTION_ADMIN').id;
    expect((await put('/approvals/types/CONCESSION', { withoutRule: 'PROCEED' })).status).toBe(422);
    expect((await put('/approvals/types/OUTPASS', { withoutRule: 'WAIT' })).status).toBe(404);
    expect((await put('/approvals/types/LEAVE', { withoutRule: 'MAYBE' })).status).toBe(422);
    expect((await get('/approvals/workflows', clerk)).status).toBe(403);
  });

  it('"wait" refuses a request until an approver is set; a rule then routes it', async () => {
    const office = (await post('/departments', { campusId: campus, name: 'Office', code: 'OFF', deptType: 'ADMIN' })).body.id;
    const acad = (await post('/departments', { campusId: campus, name: 'Academics', code: 'ACAD', deptType: 'ACADEMIC' })).body.id;
    const cat = (await post('/dept-requests/categories', { name: 'New furniture', toDepartmentId: office, slaHours: 72, requiresApproval: true })).body.id;
    const raise = (title: string) => post('/dept-requests', { campusId: campus, fromDepartmentId: acad, categoryId: cat, title, description: 'Twelve new benches for Class 1 A.' });
    // No rule, the usual choice: it goes ahead.
    expect((await raise('Benches one')).body.status).toBe('OPEN');
    // The school chooses "wait": refused, nothing created.
    expect((await put('/approvals/types/DEPT_REQUEST', { withoutRule: 'WAIT' })).body).toEqual({ entityType: 'DEPT_REQUEST', withoutRule: 'WAIT' });
    const before = (await get('/dept-requests?box=mine')).body.length;
    const refused = await raise('Benches two');
    expect(refused.status).toBe(409);
    expect(refused.body.type).toBe('approval-rule-missing');
    expect(refused.body.detail).toMatch(/Approval workflows/);
    expect((await get('/dept-requests?box=mine')).body.length).toBe(before);
    // An approver is set on the screen: the request waits for approval.
    expect((await post('/approvals/rules', { entityType: 'DEPT_REQUEST', levelNo: 1, approverRoleId: ids.adminRole })).status).toBe(201);
    expect((await raise('Benches three')).body.status).toBe('PENDING_APPROVAL');
    const t = (await get('/approvals/workflows')).body.types.find((x: { entityType: string }) => x.entityType === 'DEPT_REQUEST');
    expect(t).toMatchObject({ withoutRule: 'WAIT', rules: [{ campusId: null, levelNo: 1, minAmount: null, role: { id: ids.adminRole } }] });
    const a = await audits('APPROVAL_TYPE_SETTING');
    expect(a.at(-1)).toMatchObject({ oldValues: { withoutRule: 'PROCEED' }, newValues: { withoutRule: 'WAIT' } });
  });
});

describe('AC133 message templates', () => {
  beforeAll(async () => {
    // A student with a bill and a parent email, for the fee reminder.
    const head = (await post('/fees/heads', { name: 'Tuition fee', code: 'TUITION', feeType: 'ACADEMIC' })).body.id;
    const st = await post('/fees/structures', {
      campusId: campus, academicYearId: year, programLevelId: class1, name: 'Class 1 fees',
      instalments: [{ instalmentNo: 1, name: 'Term 1', dueDate: '2026-06-10' }], items: [{ feeHeadId: head, instalmentNo: 1, amount: '5000' }],
    });
    await post(`/fees/structures/${st.body.id}/activate`, {});
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Data');
    ws.addRow(IMPORT_TYPES.STUDENTS.columns.map((c) => c.header));
    const row: Record<string, string> = { admissionNo: 'C/1', firstName: 'Asha', lastName: 'Rao', dob: '2019-01-01', gender: 'Girl', campusCode: 'MAIN', programCode: 'SBS', className: 'Class 1', section: 'A', fatherName: 'Ravi Rao', parentPhone: '9845000101', parentEmail: 'ravi.rao@test.local' };
    ws.addRow(IMPORT_TYPES.STUDENTS.columns.map((c) => row[c.key] ?? ''));
    const job = await http().post(`${API}/imports/STUDENTS`).set(auth(A.session)).attach('file', Buffer.from(await wb.xlsx.writeBuffer()), 's.xlsx');
    await post(`/imports/jobs/${job.body.id}/commit`, {});
    ids.asha = (await get('/students?pageSize=10')).body.items[0].id;
    await post('/fees/billing/runs', { academicYearId: year, instalmentNo: 1 });
  });

  it('lists the messages a school can word; EduERP billing and security notices stay fixed', async () => {
    const list = (await get('/notifications/templates')).body as { eventCode: string; parentEmail: boolean; variables: string[]; texts: { channel: string; language: string; standard: { subject: string | null; body: string }; own: unknown }[] }[];
    const codes = list.map((e) => e.eventCode);
    expect(codes).toEqual(expect.arrayContaining(['HOMEWORK', 'FEE_REMINDER', 'ATTENDANCE_ABSENT', 'PAYMENT_LINK']));
    expect(codes).not.toContain('BILLING_DUE');
    expect(codes).not.toContain('ACCOUNT_SECURITY');
    const hw = list.find((e) => e.eventCode === 'HOMEWORK')!;
    expect(hw.texts.map((t) => `${t.channel}/${t.language}`).sort()).toEqual(['EMAIL/en', 'EMAIL/kn', 'IN_APP/en', 'IN_APP/kn']);
    const fr = list.find((e) => e.eventCode === 'FEE_REMINDER')!;
    expect(fr).toMatchObject({ parentEmail: true });
    expect(fr.variables).toContain('balance');
    expect(fr.texts).toHaveLength(2);
    expect(fr.texts[0]!.standard.body).toMatch(/\{\{balance\}\}/);
    expect(fr.texts.every((t) => t.own === null)).toBe(true);
    // Staff preferences do not list the parent emails.
    expect((await get('/notifications/preferences')).body.some((p: { eventCode: string }) => p.eventCode === 'FEE_REMINDER')).toBe(false);
    expect((await get('/notifications/templates', clerk)).status).toBe(403);
  });

  it('checks the placeholders, the channel and the subject', async () => {
    const bad = await put('/notifications/templates/FEE_REMINDER/EMAIL/en', { subject: 'Fees', body: 'Pay {{balance}} by {{deadline}}' });
    expect(bad.status).toBe(422);
    expect(bad.body.errors[0]).toMatchObject({ field: 'body', message: expect.stringContaining('{{deadline}}') });
    expect((await put('/notifications/templates/BILLING_DUE/EMAIL/en', { subject: 'x', body: 'y' })).body.type).toBe('template-fixed');
    expect((await put('/notifications/templates/FEE_REMINDER/SMS/en', { subject: null, body: 'y' })).body.type).toBe('template-channel');
    expect((await put('/notifications/templates/FEE_REMINDER/IN_APP/en', { subject: null, body: 'y' })).body.type).toBe('template-channel');
    expect((await put('/notifications/templates/FEE_REMINDER/EMAIL/fr', { subject: 'x', body: 'y' })).body.type).toBe('template-language');
    expect((await put('/notifications/templates/FEE_REMINDER/EMAIL/en', { subject: null, body: 'Pay {{balance}}' })).body.errors[0].field).toBe('subject');
  });

  it("the fee reminder follows the school's own wording, then the standard text again after reset", async () => {
    const saved = await put('/notifications/templates/FEE_REMINDER/EMAIL/en', { subject: 'Fee notice — {{student}}', body: 'Namaskara {{guardian}}, {{balance}} is pending for {{student}}.\n\n{{bills}}\n\n{{school}} accounts office' });
    expect(saved.status).toBe(200);
    expect(saved.body.own).toMatchObject({ subject: 'Fee notice — {{student}}' });
    expect((await post('/fees/reminders', { studentIds: [ids.asha], includePayLink: false })).body).toMatchObject({ sent: 1 });
    let m = await lastParentEmail('FEE_REMINDER');
    expect(m).toMatchObject({ subject: 'Fee notice — Asha Rao' });
    expect(m!.body).toMatch(/^Namaskara Ravi Rao, ₹5,000 is pending for Asha Rao\./);
    expect(m!.body).toMatch(/Tuition|Term 1/);
    // Kannada school: the Kannada standard text (the school has no own Kannada wording).
    expect((await put('/settings/general.default_language', { value: 'kn' })).status).toBe(200);
    await post('/fees/reminders', { studentIds: [ids.asha], includePayLink: false });
    m = await lastParentEmail('FEE_REMINDER');
    expect(m!.subject).toMatch(/ಶುಲ್ಕ ಬಾಕಿ/);
    expect(m!.body).toMatch(/ಪ್ರಿಯ Ravi Rao/);
    await put('/settings/general.default_language', { value: 'en' });
    // Reset: the standard English text again.
    expect((await post('/notifications/templates/FEE_REMINDER/EMAIL/en/reset', {})).body).toMatchObject({ own: null });
    await post('/fees/reminders', { studentIds: [ids.asha], includePayLink: false });
    m = await lastParentEmail('FEE_REMINDER');
    expect(m!.subject).toMatch(/: fees due for Asha Rao$/);
    expect(m!.body).toMatch(/^Dear Ravi Rao,\n\nThis is a reminder that ₹5,000 is due for Asha Rao \(C\/1\)/);
    const a = await audits('NOTIFICATION_TEMPLATE');
    expect(a.map((x) => x.action)).toEqual(['CREATE', 'DELETE']);
  });

  it('an in-app message follows the school wording too', async () => {
    expect((await put('/notifications/templates/HOMEWORK/IN_APP/en', { subject: 'New homework in {{subject}}', body: '{{title}} — hand in by {{dueDate}}' })).status).toBe(200);
    const t = (await get('/notifications/templates')).body.find((e: { eventCode: string }) => e.eventCode === 'HOMEWORK');
    expect(t.texts.find((x: { channel: string; language: string }) => x.channel === 'IN_APP' && x.language === 'en').own).toMatchObject({ body: '{{title}} — hand in by {{dueDate}}' });
  });
});

describe('AC134 admission steps', () => {
  const child = (over: Record<string, unknown> = {}) => ({
    campusId: campus, academicYearId: year, programLevelId: class1, firstName: 'Ananya', lastName: 'Rao', dob: '2020-04-12', gender: 'FEMALE',
    fatherName: 'Suresh Rao', parentPhone: '9876500001', ...over,
  });

  it('a school sets its own steps; the pass mark needs a maximum', async () => {
    expect((await post('/admissions/steps', { name: 'Entrance test', passScore: 20 })).status).toBe(422);
    expect((await post('/admissions/steps', { name: 'Entrance test', maxScore: 50, passScore: 60 })).status).toBe(422);
    expect((await post('/admissions/steps', { name: 'Entrance test', kind: 'TEST' }, clerk)).status).toBe(403);
    const t = await post('/admissions/steps', { name: 'Entrance test', kind: 'TEST', campusId: campus, programLevelIds: [class1], maxScore: 50, passScore: 20, sortOrder: 1 });
    expect(t.status).toBe(201);
    expect(t.body).toMatchObject({ maxScore: 50, passScore: 20, isRequired: true, programLevelIds: [class1] });
    ids.test = t.body.id;
    ids.interview = (await post('/admissions/steps', { name: 'Parent interview', kind: 'INTERVIEW', sortOrder: 2 })).body.id;
    ids.docs = (await post('/admissions/steps', { name: 'Documents checked', kind: 'DOCUMENTS', isRequired: false, sortOrder: 3 })).body.id;
    expect((await get('/admissions/steps', clerk)).body.map((s: { name: string }) => s.name)).toEqual(['Entrance test', 'Parent interview', 'Documents checked']);
  });

  it('an application cannot be approved until its required steps are passed', async () => {
    const a = await post('/admissions/applications', child(), clerk);
    expect(a.status).toBe(201);
    ids.app1 = a.body.id;
    const d = (await get(`/admissions/applications/${ids.app1}`, clerk)).body;
    expect(d.steps.map((s: { step: { name: string }; result: unknown }) => [s.step.name, s.result])).toEqual([['Entrance test', null], ['Parent interview', null], ['Documents checked', null]]);
    const no = await post(`/admissions/applications/${ids.app1}/decision`, { decision: 'APPROVE' });
    expect(no.status).toBe(409);
    expect(no.body).toMatchObject({ type: 'steps-pending', detail: expect.stringContaining('Entrance test, Parent interview') });

    // With a pass mark the result follows the score.
    const r1 = await put(`/admissions/applications/${ids.app1}/steps/${ids.test}`, { result: 'PASSED', score: 15, heldOn: '2026-11-20' }, clerk);
    expect(r1.body).toMatchObject({ result: 'NOT_PASSED', score: 15, status: 'UNDER_REVIEW' });
    expect((await put(`/admissions/applications/${ids.app1}/steps/${ids.test}`, { result: 'PASSED', score: 60, heldOn: '2026-11-20' }, clerk)).status).toBe(422);
    expect((await put(`/admissions/applications/${ids.app1}/steps/${ids.test}`, { result: 'PASSED', heldOn: '2026-11-20' }, clerk)).status).toBe(422);
    expect((await put(`/admissions/applications/${ids.app1}/steps/${ids.interview}`, { result: 'PASSED', score: 5, heldOn: '2026-11-21' }, clerk)).status).toBe(422);
    expect((await put(`/admissions/applications/${ids.app1}/steps/${ids.test}`, { result: 'ABSENT', score: 5, heldOn: '2026-11-21' }, clerk)).status).toBe(422);
    // A retest is recorded over the first result (kept in the audit log).
    expect((await put(`/admissions/applications/${ids.app1}/steps/${ids.test}`, { result: 'NOT_PASSED', score: 34.5, heldOn: '2026-11-25', remarks: 'Retest' }, clerk)).body.result).toBe('PASSED');
    expect((await post(`/admissions/applications/${ids.app1}/decision`, { decision: 'APPROVE' })).body.detail).toMatch(/Parent interview/);
    expect((await put(`/admissions/applications/${ids.app1}/steps/${ids.interview}`, { result: 'PASSED', heldOn: '2026-11-26' }, clerk)).status).toBe(200);
    const list = (await get('/admissions/applications', clerk)).body.rows.find((r: { id: string }) => r.id === ids.app1);
    expect(list.steps).toEqual({ total: 3, passed: 2 });
    // Reject and wait-list stay possible at any time; approval now works (documents are optional).
    expect((await post(`/admissions/applications/${ids.app1}/decision`, { decision: 'APPROVE' })).status).toBeLessThan(300);
    expect((await put(`/admissions/applications/${ids.app1}/steps/${ids.docs}`, { result: 'PASSED', heldOn: '2026-11-27' }, clerk)).body.type).toBe('application-locked');
    const au = await audits('ADMISSION_STEP_RESULT');
    expect(au.filter((x) => x.action === 'UPDATE').length).toBeGreaterThanOrEqual(1);
    expect(au.at(-1)!.newValues).toMatchObject({ step: 'Parent interview', result: 'PASSED' });
  });

  it('steps follow the class; a step switched off no longer blocks', async () => {
    const b = await post('/admissions/applications', child({ programLevelId: class2, firstName: 'Bhavya', parentPhone: '9876500002', dob: '2019-03-03' }), clerk);
    const d = (await get(`/admissions/applications/${b.body.id}`, clerk)).body;
    expect(d.steps.map((s: { step: { name: string } }) => s.step.name)).toEqual(['Parent interview', 'Documents checked']);
    expect((await put(`/admissions/applications/${b.body.id}/steps/${ids.test}`, { result: 'PASSED', score: 40, heldOn: '2026-11-20' }, clerk)).status).toBe(404);
    expect((await post(`/admissions/applications/${b.body.id}/decision`, { decision: 'WAITLIST' })).status).toBeLessThan(300);
    expect((await patch(`/admissions/steps/${ids.interview}`, { isActive: false })).body.isActive).toBe(false);
    expect((await post(`/admissions/applications/${b.body.id}/decision`, { decision: 'APPROVE' })).status).toBeLessThan(300);
    expect((await patch(`/admissions/steps/${ids.test}`, { passScore: 70 })).status).toBe(422);
  });
});

describe('AC135 platform support for school administrators', () => {
  it('lists the administrators without passwords; only platform staff', async () => {
    const list = (await http().get(`${API}/platform/tenants/${A.tenantId}/admins`).set(auth(platform))).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ email: A.admin.email, hasPassword: true, scope: 'ALL', locked: false });
    expect(JSON.stringify(list)).not.toMatch(/password_hash|passwordHash|\$argon/);
    ids.adminUser = list[0].userId;
    expect((await get(`/platform/tenants/${A.tenantId}/admins`)).status).toBe(403);
    expect((await http().get(`${API}/platform/tenants/${A.tenantId}/admins`).set(auth(clerk))).status).toBe(403);
  });

  it('sends a password link (never sets a password) and records it', async () => {
    const r = await http().post(`${API}/platform/tenants/${A.tenantId}/admins/${ids.adminUser}/password-link`).set(auth(platform)).send({});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ sent: true, kind: 'RESET', email: A.admin.email });
    const db = ownerDb();
    const ev = await db.outboxEvent.findFirst({ where: { eventType: 'auth.password_reset', aggregateId: ids.adminUser }, orderBy: { occurredAt: 'desc' } });
    await db.$disconnect();
    expect(ev).not.toBeNull();
    // Only for administrators of that institution.
    expect((await http().post(`${API}/platform/tenants/${A.tenantId}/admins/${ids.clerkUser}/password-link`).set(auth(platform)).send({})).status).toBe(404);
    const a = await audits('USER');
    expect(a.at(-1)!.newValues).toMatchObject({ passwordLinkSent: 'RESET', by: 'PLATFORM' });
  });

  it('changes an administrator email under the rules: signs them out, link to the new address, notice to the old', async () => {
    const url = `${API}/platform/tenants/${A.tenantId}/admins/${ids.adminUser}/email`;
    expect((await http().patch(url).set(auth(platform)).send({ email: 'not-an-email', reason: 'Old email closed' })).status).toBe(422);
    expect((await http().patch(url).set(auth(platform)).send({ email: 'new.admin@test.local', reason: 'no' })).status).toBe(422);
    const taken = await http().patch(url).set(auth(platform)).send({ email: ids.clerkEmail, reason: 'Old email closed' });
    expect(taken.status).toBe(409);
    expect(taken.body.type).toBe('email-taken');
    const newEmail = `new.${Date.now().toString(36)}@test.local`;
    const ok = await http().patch(url).set(auth(platform)).send({ email: newEmail, reason: 'The old school email was closed' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ email: newEmail, passwordLinkSent: true, oldNotified: true });
    // Signed out: the old refresh tokens are revoked; the same password works with the new email.
    const db = ownerDb();
    const live = await db.refreshToken.count({ where: { userId: ids.adminUser, revokedAt: null } });
    const evs = await db.outboxEvent.findMany({ where: { aggregateId: ids.adminUser, eventType: { in: ['auth.email_changed', 'auth.password_reset'] } }, orderBy: { occurredAt: 'desc' }, take: 2 });
    await db.$disconnect();
    expect(live).toBe(0);
    expect(evs.map((e) => e.eventType).sort()).toEqual(['auth.email_changed', 'auth.password_reset']);
    expect(evs.find((e) => e.eventType === 'auth.email_changed')!.payload).toMatchObject({ oldEmail: A.admin.email });
    expect((await http().post(`${API}/auth/login`).send({ identifier: newEmail, password: A.admin.password })).status).toBe(200);
    expect((await http().post(`${API}/auth/login`).send({ identifier: A.admin.email, password: A.admin.password })).status).toBe(401);
    const a = await audits('USER');
    expect(a.at(-1)).toMatchObject({ reason: 'The old school email was closed', oldValues: { email: A.admin.email }, newValues: { email: newEmail } });
    A.admin.email = newEmail;
    A.session = await login(app, newEmail, A.admin.password);
  });

  it('refuses a person who also works in another institution', async () => {
    const B = await createTenant(app, platform, 'Other');
    expect((await post('/users/invite', { fullName: 'Shared Admin', email: A.admin.email, roleCode: 'INSTITUTION_ADMIN' }, B.session)).status).toBe(201);
    const r = await http().patch(`${API}/platform/tenants/${A.tenantId}/admins/${ids.adminUser}/email`).set(auth(platform)).send({ email: 'another@test.local', reason: 'Testing the rule' });
    expect(r.status).toBe(409);
    expect(r.body.type).toBe('shared-user');
  });
});
