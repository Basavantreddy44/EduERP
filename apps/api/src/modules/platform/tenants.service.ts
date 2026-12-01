import { EntitlementsService } from './entitlements.service';
import { HttpStatus, Injectable } from '@nestjs/common';
import { hash } from '@node-rs/argon2';
import { CORE_MODULES, EDITIONS, EditionCode, MODULES, SYSTEM_ROLES, ChangeAdminEmailInput, ChangeEditionInput, CreateTenantInput, editionModules } from '@eduerp/shared';
import type { Tx } from '../../common/prisma.service';
import { Db } from '../../common/prisma.service';
import { AuditService } from '../../common/audit.service';
import { OutboxService } from '../../common/outbox.service';
import { AppError, Conflict, NotFound } from '../../common/problem';
import { ACCOUNT_EVENTS } from '../auth/account-links.service';

const ADMIN_ROLE = 'INSTITUTION_ADMIN';
import type { AuthContext } from '../../common/auth-context';
import type { ClientInfo } from '../../common/decorators';

const TENANT_FIELDS = {
  id: true, name: true, nameLocal: true, slug: true, institutionType: true, email: true, phone: true,
  city: true, state: true, defaultLanguage: true, status: true, edition: true, createdAt: true,
} as const;

@Injectable()
export class TenantsService {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  list(edition?: string) {
    return this.db.run({ isPlatform: true }, (tx) => tx.tenant.findMany({ where: edition ? { edition } : {}, select: TENANT_FIELDS, orderBy: { createdAt: 'desc' } }));
  }

  /**
   * What changing the edition would do (E2). Modules follow the new edition only while the institution
   * has no live plan (with a plan, the plan decides); platform overrides and core modules never change;
   * the new edition's roles are added when missing; nothing is deleted.
   */
  private async editionChanges(tx: Tx, tenantId: string, to: EditionCode) {
    const [sub, rows, roles] = await Promise.all([
      tx.tenantSubscription.findFirst({ where: { tenantId, status: { in: ['TRIAL', 'ACTIVE'] } }, select: { id: true } }),
      tx.tenantModule.findMany({ where: { tenantId }, select: { moduleCode: true, isEnabled: true, source: true } }),
      tx.role.findMany({ where: { tenantId }, select: { code: true } }),
    ]);
    const followsPlan = !!sub;
    const switchOn: string[] = [];
    const switchOff: string[] = [];
    if (!followsPlan) {
      for (const m of editionModules(to)) {
        if ((CORE_MODULES as string[]).includes(m.code)) continue;
        const r = rows.find((x) => x.moduleCode === m.code);
        if (r?.source === 'OVERRIDE') continue;
        const now = !!r?.isEnabled;
        if (m.isEnabled && !now) switchOn.push(m.code);
        if (!m.isEnabled && now) switchOff.push(m.code);
      }
    }
    const have = new Set(roles.map((r) => r.code));
    const rolesAdded = EDITIONS[to].roles.filter((r) => !have.has(r.code));
    return { followsPlan, switchOn, switchOff, rolesAdded };
  }

  async editionPreview(id: string, to: EditionCode) {
    return this.db.run({ isPlatform: true, tenantId: id }, async (tx) => {
      const t = await tx.tenant.findUnique({ where: { id }, select: { edition: true } });
      if (!t) throw NotFound('Institution');
      const c = await this.editionChanges(tx, id, to);
      const name = (code: string) => MODULES.find((m) => m.code === code)?.name ?? code;
      return {
        from: t.edition, to, followsPlan: c.followsPlan,
        switchOn: c.switchOn.map((code) => ({ code, name: name(code) })),
        switchOff: c.switchOff.map((code) => ({ code, name: name(code) })),
        rolesAdded: c.rolesAdded.map((r) => ({ code: r.code, name: r.name })),
      };
    });
  }

  async changeEdition(id: string, input: ChangeEditionInput, auth: AuthContext, client: ClientInfo) {
    return this.db.run({ isPlatform: true, tenantId: id }, async (tx) => {
      const before = await tx.tenant.findUnique({ where: { id }, select: { edition: true } });
      if (!before) throw NotFound('Institution');
      if (before.edition === input.edition) throw Conflict('edition-same', 'The institution already has this edition');
      const c = await this.editionChanges(tx, id, input.edition);
      for (const code of [...c.switchOn, ...c.switchOff]) {
        const isEnabled = c.switchOn.includes(code);
        await tx.tenantModule.upsert({
          where: { tenantId_moduleCode: { tenantId: id, moduleCode: code } },
          update: { isEnabled, source: 'PLAN', updatedBy: auth.userId },
          create: { tenantId: id, moduleCode: code, isEnabled, source: 'PLAN', updatedBy: auth.userId },
        });
      }
      if (c.rolesAdded.length) {
        const perms = await tx.permission.findMany({ select: { id: true, code: true } });
        const permId = new Map(perms.map((p) => [p.code, p.id]));
        for (const r of c.rolesAdded) {
          const role = await tx.role.create({ data: { tenantId: id, code: r.code, name: r.name, isSystem: true, createdBy: auth.userId } });
          await tx.rolePermission.createMany({ data: r.permissions.filter((p) => permId.has(p)).map((p) => ({ tenantId: id, roleId: role.id, permissionId: permId.get(p)!, createdBy: auth.userId })) });
        }
      }
      const after = await tx.tenant.update({ where: { id }, data: { edition: input.edition, updatedBy: auth.userId }, select: TENANT_FIELDS });
      await this.audit.log(tx, {
        tenantId: id, userId: auth.userId, action: 'UPDATE', entityType: 'TENANT_EDITION', entityId: id,
        oldValues: { edition: before.edition },
        newValues: { edition: input.edition, switchedOn: c.switchOn, switchedOff: c.switchOff, rolesAdded: c.rolesAdded.map((r) => r.code) },
        reason: input.reason,
      }, client);
      return after;
    });
  }

  /**
   * Provisions a new institution in ONE transaction: tenant row, system roles with permissions,
   * the institution admin (new or existing user), membership, all-campus admin role, audit.
   */
  async create(input: CreateTenantInput, auth: AuthContext, client: ClientInfo) {
    const { admin, ...t } = input;
    const passwordHash = await hash(admin.password);

    return this.db.run({ isPlatform: true, loginIdentifier: admin.email }, async (tx) => {
      if (await tx.tenant.findUnique({ where: { slug: t.slug }, select: { id: true } })) {
        throw Conflict('slug-taken', `The address "${t.slug}" is already used by another institution`);
      }
      const tenant = await tx.tenant.create({ data: { ...t, status: 'TRIAL', createdBy: auth.userId }, select: TENANT_FIELDS });

      // From here on, RLS must accept rows for the new tenant.
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenant.id}, true)`;

      const perms = await tx.permission.findMany({ select: { id: true, code: true } });
      const permId = new Map(perms.map((p) => [p.code, p.id]));
      const roleIds: Record<string, string> = {};
      for (const r of [...SYSTEM_ROLES, ...EDITIONS[t.edition as EditionCode].roles]) {
        const role = await tx.role.create({ data: { tenantId: tenant.id, code: r.code, name: r.name, isSystem: true, createdBy: auth.userId } });
        roleIds[r.code] = role.id;
        await tx.rolePermission.createMany({
          data: r.permissions.filter((c) => permId.has(c)).map((c) => ({ tenantId: tenant.id, roleId: role.id, permissionId: permId.get(c)!, createdBy: auth.userId })),
        });
      }

      const existing = await tx.user.findUnique({ where: { email: admin.email }, select: { id: true } });
      const adminUser = existing ?? (await tx.user.create({ data: { email: admin.email, fullName: admin.fullName, passwordHash }, select: { id: true } }));
      await tx.userTenant.create({ data: { tenantId: tenant.id, userId: adminUser.id, userType: 'STAFF', status: 'ACTIVE', createdBy: auth.userId } });
      await tx.userRole.create({ data: { tenantId: tenant.id, userId: adminUser.id, roleId: roleIds.INSTITUTION_ADMIN, campusId: null, createdBy: auth.userId } });
      await EntitlementsService.seedTrialModules(tx, tenant.id, auth.userId, t.edition as EditionCode);

      await this.audit.log(tx, { tenantId: tenant.id, userId: auth.userId, action: 'CREATE', entityType: 'TENANT', entityId: tenant.id, newValues: { ...tenant, adminEmail: admin.email } }, client);
      return { ...tenant, adminUserId: adminUser.id, adminExisted: !!existing };
    });
  }

  async setStatus(id: string, status: string, reason: string, auth: AuthContext, client: ClientInfo) {
    return this.db.run({ isPlatform: true, tenantId: id }, async (tx) => {
      const before = await tx.tenant.findUnique({ where: { id }, select: TENANT_FIELDS });
      if (!before) throw NotFound('Institution');
      const after = await tx.tenant.update({ where: { id }, data: { status, billingHold: false, updatedBy: auth.userId }, select: TENANT_FIELDS });
      await this.audit.log(tx, { tenantId: id, userId: auth.userId, action: 'STATUS_CHANGE', entityType: 'TENANT', entityId: id, oldValues: { status: before.status }, newValues: { status }, reason }, client);
      return after;
    });
  }

  // ───────────── School administrators (Phase 23A) ─────────────

  /** The institution's administrators (Institution Admin role), for support. Never shows a password. */
  async admins(id: string) {
    return this.db.run({ isPlatform: true, tenantId: id }, async (tx) => {
      if (!(await tx.tenant.findUnique({ where: { id }, select: { id: true } }))) throw NotFound('Institution');
      const roles = await tx.userRole.findMany({
        where: { role: { code: ADMIN_ROLE } },
        select: { campusId: true, campus: { select: { name: true } }, user: { select: { id: true, fullName: true, email: true, passwordHash: true, status: true, lastLoginAt: true, lockedUntil: true, platformRole: true } } },
      });
      const members = await tx.userTenant.findMany({ where: { userId: { in: roles.map((r) => r.user.id) } }, select: { userId: true, status: true } });
      const byUser = new Map<string, { user: (typeof roles)[number]['user']; campuses: string[]; all: boolean }>();
      for (const r of roles) {
        const e = byUser.get(r.user.id) ?? { user: r.user, campuses: [], all: false };
        if (r.campusId) e.campuses.push(r.campus?.name ?? '');
        else e.all = true;
        byUser.set(r.user.id, e);
      }
      return [...byUser.values()]
        .filter((e) => members.some((m) => m.userId === e.user.id && m.status === 'ACTIVE'))
        .map(({ user: u, campuses, all }) => ({
          userId: u.id, fullName: u.fullName, email: u.email, hasPassword: !!u.passwordHash, status: u.status, lastLoginAt: u.lastLoginAt,
          locked: !!u.lockedUntil && u.lockedUntil > new Date(), scope: all ? 'ALL' : campuses.join(', '),
        }))
        .sort((a, b) => a.fullName.localeCompare(b.fullName));
    });
  }

  /** The person must be an active administrator of this institution. */
  private async adminOf(tx: Tx, tenantId: string, userId: string) {
    const ok = await tx.userRole.findFirst({ where: { userId, role: { code: ADMIN_ROLE } }, select: { id: true } });
    const member = await tx.userTenant.findUnique({ where: { tenantId_userId: { tenantId, userId } }, select: { status: true } });
    const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, fullName: true, email: true, passwordHash: true, status: true, platformRole: true } });
    if (!ok || member?.status !== 'ACTIVE' || !user) throw NotFound('Administrator');
    return user;
  }

  /**
   * Sends the administrator a password link by email: a reset link, or a set-up link if they never set a
   * password. The platform never sees or sets the password (Phase 23A).
   */
  async adminPasswordLink(tenantId: string, userId: string, auth: AuthContext, client: ClientInfo) {
    return this.db.run({ isPlatform: true, tenantId }, async (tx) => {
      const user = await this.adminOf(tx, tenantId, userId);
      if (!user.email) throw Conflict('no-email', 'This administrator has no email address. Change the email first.');
      if (user.status === 'DISABLED') throw Conflict('user-disabled', 'This person is switched off');
      const recent = await tx.authToken.count({ where: { userId, createdAt: { gt: new Date(Date.now() - 3_600_000) } } });
      if (recent >= 3) throw Conflict('too-many-links', 'Three links were sent in the last hour. Ask them to use the newest one or try again later.');
      if (user.passwordHash) await this.outbox.add(tx, { tenantId: null, eventType: ACCOUNT_EVENTS.PASSWORD_RESET, aggregateType: 'USER', aggregateId: userId, payload: { userId } });
      else await this.outbox.add(tx, { tenantId, eventType: ACCOUNT_EVENTS.INVITE, aggregateType: 'USER', aggregateId: userId, payload: { userId, invitedBy: auth.userId } });
      const kind = user.passwordHash ? 'RESET' : 'SET_UP';
      await this.audit.log(tx, { tenantId, userId: auth.userId, action: 'UPDATE', entityType: 'USER', entityId: userId, newValues: { passwordLinkSent: kind, by: 'PLATFORM' } }, client);
      return { sent: true, kind, email: user.email };
    });
  }

  /**
   * Changes an administrator's sign-in email when the old one cannot be used (Phase 23A). Only for a person
   * who belongs to this institution alone and is not platform staff (the email is their identity everywhere).
   * Signs them out everywhere, sends a password link to the new address and a notice to the old one.
   */
  async changeAdminEmail(tenantId: string, userId: string, input: ChangeAdminEmailInput, auth: AuthContext, client: ClientInfo) {
    // Memberships of the person in every institution are only visible in their own context.
    const memberships = await this.db.run({ userId }, (tx) => tx.userTenant.count({ where: { userId, status: { not: 'REMOVED' } } }));
    return this.db.run({ isPlatform: true, tenantId, loginIdentifier: input.email }, async (tx) => {
      const user = await this.adminOf(tx, tenantId, userId);
      if (user.platformRole) throw Conflict('platform-user', 'This person is EduERP staff; their email cannot be changed here');
      if (memberships > 1) throw Conflict('shared-user', 'This person also works in another institution. Their email can only be changed by them.');
      if (user.email === input.email) throw Conflict('same-email', 'That is already their email');
      const taken = await tx.user.findUnique({ where: { email: input.email }, select: { id: true } });
      if (taken) throw new AppError(HttpStatus.CONFLICT, 'email-taken', 'Another person already signs in with this email', [{ field: 'email', message: 'Another person already signs in with this email' }]);
      await tx.user.update({ where: { id: userId }, data: { email: input.email, failedLoginCount: 0, lockedUntil: null } });
      await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.authToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } });
      if (user.email) await this.outbox.add(tx, { tenantId: null, eventType: ACCOUNT_EVENTS.EMAIL_CHANGED, aggregateType: 'USER', aggregateId: userId, payload: { userId, oldEmail: user.email } });
      if (user.passwordHash) await this.outbox.add(tx, { tenantId: null, eventType: ACCOUNT_EVENTS.PASSWORD_RESET, aggregateType: 'USER', aggregateId: userId, payload: { userId } });
      else await this.outbox.add(tx, { tenantId, eventType: ACCOUNT_EVENTS.INVITE, aggregateType: 'USER', aggregateId: userId, payload: { userId, invitedBy: auth.userId } });
      await this.audit.log(tx, { tenantId, userId: auth.userId, action: 'UPDATE', entityType: 'USER', entityId: userId, oldValues: { email: user.email }, newValues: { email: input.email, signedOut: true, passwordLinkSent: true, by: 'PLATFORM' }, reason: input.reason }, client);
      return { userId, email: input.email, passwordLinkSent: true, oldNotified: !!user.email };
    });
  }
}
