import { HttpStatus, Injectable } from '@nestjs/common';
import {
  Channel, DEFAULT_TEMPLATES, EDITABLE_CHANNELS, Language, NOTIFICATION_EVENTS, NotificationEvent, NotificationEventCode, PutPreferenceInput, PutTemplateInput,
  SETTINGS_BY_KEY, renderTemplate, templateEditable, unknownPlaceholders,
} from '@eduerp/shared';
import { Db, Tx } from '../../common/prisma.service';
import { OutboxService, EVENTS } from '../../common/outbox.service';
import type { AuthContext } from '../../common/auth-context';
import type { ClientInfo } from '../../common/decorators';
import { AuditService } from '../../common/audit.service';
import { AppError, NotFound } from '../../common/problem';

export interface NotifyRequest {
  tenantId: string;
  userIds: string[];
  eventCode: NotificationEventCode;
  vars: Record<string, string | number | null | undefined>;
  entityType?: string;
  entityId?: string;
}

type Tpl = { tenantId: string | null; channel: string; language: string; subject: string | null; body: string };

/** Institution override beats platform default; requested language beats English. */
function pickTemplate(all: Tpl[], channel: Channel, lang: Language): Tpl | undefined {
  const order: [boolean, Language][] = [[true, lang], [false, lang], [true, 'en'], [false, 'en']];
  for (const [own, l] of order) {
    const t = all.find((x) => x.channel === channel && x.language === l && (own ? x.tenantId !== null : x.tenantId === null));
    if (t) return t;
  }
  return undefined;
}

/** Standard texts that are not in the database yet (added after the database was seeded) come from the code. */
function standardTemplates(eventCode: string, inDb: { tenantId: string | null; channel: string; language: string }[]): Tpl[] {
  return DEFAULT_TEMPLATES.filter((d) => d.eventCode === eventCode && !inDb.some((r) => r.tenantId === null && r.channel === d.channel && r.language === d.language))
    .map((d) => ({ tenantId: null, channel: d.channel, language: d.language, subject: d.subject, body: d.body }));
}

/** The school's language for a campus (setting general.default_language: campus → institution → default). */
async function schoolLanguage(tx: Tx, campusId: string | null): Promise<Language> {
  const rows = await tx.setting.findMany({ where: { settingKey: 'general.default_language', OR: [{ campusId: null }, ...(campusId ? [{ campusId }] : [])] }, select: { campusId: true, settingValue: true } });
  const v = (campusId ? rows.find((r) => r.campusId === campusId) : undefined)?.settingValue ?? rows.find((r) => r.campusId === null)?.settingValue ?? SETTINGS_BY_KEY['general.default_language']!.defaultValue;
  return v === 'kn' ? 'kn' : 'en';
}

/**
 * Notifications core. `notify` runs inside the caller's (tenant) transaction:
 *  - IN_APP: always written to the recipient's inbox.
 *  - EMAIL (and later SMS/WhatsApp/push): a delivery row plus an outbox event; the worker sends it.
 *    Opt-outs are honoured unless the event is mandatory; skipped deliveries are recorded with the reason.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly db: Db,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  /**
   * An email to someone who is not a user (e.g. a parent). Recorded as an already-read notification of
   * the staff member who sent it (so it is traceable) with one email delivery, sent by the worker.
   */
  async emailExternal(tx: Tx, req: { tenantId: string; senderUserId: string; to: string; subject: string; body: string; eventCode: string; entityType?: string; entityId?: string }) {
    const n = await tx.notification.create({
      data: { tenantId: req.tenantId, userId: req.senderUserId, eventCode: req.eventCode, title: req.subject.slice(0, 200), message: `Sent to ${req.to}`, entityType: req.entityType ?? null, entityId: req.entityId ?? null, readAt: new Date() },
      select: { id: true },
    });
    const d = await tx.notificationDelivery.create({ data: { tenantId: req.tenantId, notificationId: n.id, channel: 'EMAIL', recipient: req.to, status: 'QUEUED' }, select: { id: true } });
    await this.outbox.add(tx, {
      tenantId: req.tenantId, eventType: EVENTS.NOTIFICATION_EMAIL, aggregateType: 'NOTIFICATION_DELIVERY', aggregateId: d.id,
      payload: { deliveryId: d.id, to: req.to, subject: req.subject.slice(0, 200), body: req.body, language: 'en' }, dedupeKey: `delivery:${d.id}`,
    });
    return d.id;
  }

  /**
   * An email to a parent worded by the school's template (or the standard text) in the school's
   * language for that campus (Phase 23A). Same recording and sending as `emailExternal`.
   */
  async emailParent(tx: Tx, req: { tenantId: string; campusId: string | null; senderUserId: string; to: string; eventCode: 'ATTENDANCE_ABSENT' | 'FEE_REMINDER' | 'PAYMENT_LINK'; vars: Record<string, string>; entityType?: string; entityId?: string }) {
    const lang = await schoolLanguage(tx, req.campusId);
    const own = await tx.notificationTemplate.findMany({ where: { eventCode: req.eventCode, channel: 'EMAIL', isActive: true }, select: { tenantId: true, channel: true, language: true, subject: true, body: true } });
    const tpl = pickTemplate([...own, ...standardTemplates(req.eventCode, own)], 'EMAIL', lang)!;
    return this.emailExternal(tx, {
      tenantId: req.tenantId, senderUserId: req.senderUserId, to: req.to, eventCode: req.eventCode, entityType: req.entityType, entityId: req.entityId,
      subject: renderTemplate(tpl.subject ?? NOTIFICATION_EVENTS[req.eventCode].label, req.vars).slice(0, 200),
      body: renderTemplate(tpl.body, req.vars),
    });
  }

  // ───────────── Message templates (Phase 23A) ─────────────

  /** Every message the school can word: the standard text and the school's own, per channel and language. */
  templates(auth: AuthContext) {
    return this.db.run(this.ctx(auth), async (tx) => {
      const rows = await tx.notificationTemplate.findMany({ where: { isActive: true }, select: { tenantId: true, eventCode: true, channel: true, language: true, subject: true, body: true, updatedAt: true } });
      return Object.values(NOTIFICATION_EVENTS)
        .filter((e) => templateEditable(e.code))
        .map((e) => {
          const ev = e as NotificationEvent;
          const mine = rows.filter((r) => r.eventCode === e.code);
          const std = [...mine.filter((r) => r.tenantId === null), ...standardTemplates(e.code, mine)];
          const channels = (ev.channels as Channel[]).filter((c) => EDITABLE_CHANNELS.includes(c));
          return {
            eventCode: e.code, label: e.label, variables: ev.variables, parentEmail: !!ev.parentEmail, mandatory: ev.mandatory,
            texts: channels.flatMap((channel) => (['en', 'kn'] as Language[]).map((language) => {
              const s = std.find((t) => t.channel === channel && t.language === language);
              const o = mine.find((t) => t.tenantId !== null && t.channel === channel && t.language === language);
              return {
                channel, language,
                standard: { subject: s?.subject ?? (channel === 'IN_APP' ? e.label : null), body: s?.body ?? '' },
                own: o ? { subject: o.subject, body: o.body, updatedAt: o.updatedAt } : null,
              };
            })),
          };
        });
    });
  }

  private checkTemplateKey(eventCode: string, channel: string, language: string) {
    if (!templateEditable(eventCode)) throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'template-fixed', 'This message cannot be reworded');
    const ev = NOTIFICATION_EVENTS[eventCode as NotificationEventCode] as NotificationEvent;
    if (!EDITABLE_CHANNELS.includes(channel as Channel) || !ev.channels.includes(channel as Channel)) throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'template-channel', `${ev.label} is not sent by ${channel}`);
    if (!['en', 'kn'].includes(language)) throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'template-language', 'Language must be English or Kannada');
    return ev;
  }

  async putTemplate(eventCode: string, channel: string, language: string, input: PutTemplateInput, auth: AuthContext, client: ClientInfo) {
    const ev = this.checkTemplateKey(eventCode, channel, language);
    const unknown = unknownPlaceholders(`${input.subject ?? ''} ${input.body}`, ev.variables);
    if (unknown.length) {
      throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'template-placeholder', `This message cannot use ${unknown.map((u) => `{{${u}}}`).join(', ')}`, [{ field: 'body', message: `Not available in this message: ${unknown.map((u) => `{{${u}}}`).join(', ')}` }]);
    }
    if (channel === 'EMAIL' && !input.subject) throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation-failed', 'An email needs a subject', [{ field: 'subject', message: 'An email needs a subject' }]);
    return this.db.run(this.ctx(auth), async (tx) => {
      const before = await tx.notificationTemplate.findFirst({ where: { tenantId: auth.tenantId!, eventCode, channel, language } });
      const data = { subject: input.subject ?? null, body: input.body, isActive: true, updatedBy: auth.userId };
      const row = before
        ? await tx.notificationTemplate.update({ where: { id: before.id }, data })
        : await tx.notificationTemplate.create({ data: { ...data, tenantId: auth.tenantId!, eventCode, channel, language, createdBy: auth.userId } });
      await this.audit.log(tx, { tenantId: auth.tenantId!, userId: auth.userId, action: before ? 'UPDATE' : 'CREATE', entityType: 'NOTIFICATION_TEMPLATE', entityId: row.id, oldValues: before ? { subject: before.subject, body: before.body } : undefined, newValues: { eventCode, channel, language, subject: row.subject, body: row.body } }, client);
      return { eventCode, channel, language, own: { subject: row.subject, body: row.body, updatedAt: row.updatedAt } };
    });
  }

  /** Back to the standard text: the school's own wording is removed (kept in the audit log). */
  async resetTemplate(eventCode: string, channel: string, language: string, auth: AuthContext, client: ClientInfo) {
    this.checkTemplateKey(eventCode, channel, language);
    return this.db.run(this.ctx(auth), async (tx) => {
      const before = await tx.notificationTemplate.findFirst({ where: { tenantId: auth.tenantId!, eventCode, channel, language } });
      if (before) {
        await tx.notificationTemplate.delete({ where: { id: before.id } });
        await this.audit.log(tx, { tenantId: auth.tenantId!, userId: auth.userId, action: 'DELETE', entityType: 'NOTIFICATION_TEMPLATE', entityId: before.id, oldValues: { eventCode, channel, language, subject: before.subject, body: before.body } }, client);
      }
      return { eventCode, channel, language, own: null };
    });
  }

  async notify(tx: Tx, req: NotifyRequest): Promise<{ notificationIds: string[] }> {
    const def = NOTIFICATION_EVENTS[req.eventCode];
    const userIds = [...new Set(req.userIds)];
    if (!userIds.length) return { notificationIds: [] };

    const [users, prefs, templates] = await Promise.all([
      tx.user.findMany({ where: { id: { in: userIds }, status: 'ACTIVE' }, select: { id: true, email: true, preferredLanguage: true } }),
      tx.notificationPreference.findMany({ where: { userId: { in: userIds }, eventCode: req.eventCode }, select: { userId: true, channel: true, isEnabled: true } }),
      tx.notificationTemplate.findMany({ where: { eventCode: req.eventCode, isActive: true }, select: { tenantId: true, channel: true, language: true, subject: true, body: true } }),
    ]);

    const ids: string[] = [];
    for (const user of users) {
      const lang: Language = user.preferredLanguage === 'kn' ? 'kn' : 'en';
      const inApp = pickTemplate(templates, 'IN_APP', lang);
      const title = renderTemplate(inApp?.subject ?? def.label, req.vars).slice(0, 200);
      const message = renderTemplate(inApp?.body ?? '', req.vars);
      const n = await tx.notification.create({
        data: { tenantId: req.tenantId, userId: user.id, eventCode: req.eventCode, title, message, entityType: req.entityType ?? null, entityId: req.entityId ?? null },
        select: { id: true },
      });
      ids.push(n.id);

      for (const channel of def.channels.filter((c) => c !== 'IN_APP') as Channel[]) {
        const optedOut = prefs.some((p) => p.userId === user.id && p.channel === channel && !p.isEnabled);
        const recipient = channel === 'EMAIL' ? user.email : null;
        const skip = !def.mandatory && optedOut ? 'opted-out' : !recipient ? `no-${channel.toLowerCase()}-address` : null;
        const delivery = await tx.notificationDelivery.create({
          data: { tenantId: req.tenantId, notificationId: n.id, channel, recipient: recipient ?? '-', status: skip ? 'SKIPPED' : 'QUEUED', errorMessage: skip },
          select: { id: true },
        });
        if (skip || channel !== 'EMAIL') continue;
        const tpl = pickTemplate(templates, 'EMAIL', lang);
        await this.outbox.add(tx, {
          tenantId: req.tenantId,
          eventType: EVENTS.NOTIFICATION_EMAIL,
          aggregateType: 'NOTIFICATION_DELIVERY',
          aggregateId: delivery.id,
          payload: { deliveryId: delivery.id, to: recipient, subject: renderTemplate(tpl?.subject ?? title, req.vars).slice(0, 200), body: renderTemplate(tpl?.body ?? message, req.vars), language: lang },
          dedupeKey: `delivery:${delivery.id}`,
        });
      }
    }
    return { notificationIds: ids };
  }

  // ───────────── Inbox (current user, current institution) ─────────────

  private ctx(auth: AuthContext) {
    return { tenantId: auth.tenantId, userId: auth.userId };
  }

  inbox(auth: AuthContext, unreadOnly: boolean, limit: number) {
    return this.db.run(this.ctx(auth), async (tx) => {
      const [items, unreadCount] = await Promise.all([
        tx.notification.findMany({
          where: { userId: auth.userId, ...(unreadOnly ? { readAt: null } : {}) },
          orderBy: { createdAt: 'desc' },
          take: limit,
          select: { id: true, eventCode: true, title: true, message: true, entityType: true, entityId: true, readAt: true, createdAt: true },
        }),
        tx.notification.count({ where: { userId: auth.userId, readAt: null } }),
      ]);
      return { items, unreadCount };
    });
  }

  async markRead(id: string, auth: AuthContext) {
    return this.db.run(this.ctx(auth), async (tx) => {
      const res = await tx.notification.updateMany({ where: { id, userId: auth.userId, readAt: null }, data: { readAt: new Date() } });
      if (!res.count && !(await tx.notification.findFirst({ where: { id, userId: auth.userId }, select: { id: true } }))) throw NotFound('Notification');
      return { id, read: true };
    });
  }

  markAllRead(auth: AuthContext) {
    return this.db.run(this.ctx(auth), async (tx) => {
      const res = await tx.notification.updateMany({ where: { userId: auth.userId, readAt: null }, data: { readAt: new Date() } });
      return { updated: res.count };
    });
  }

  preferences(auth: AuthContext) {
    return this.db.run(this.ctx(auth), async (tx) => {
      const rows = await tx.notificationPreference.findMany({ where: { userId: auth.userId }, select: { eventCode: true, channel: true, isEnabled: true } });
      return Object.values(NOTIFICATION_EVENTS).filter((e) => !(e as NotificationEvent).parentEmail).flatMap((e) =>
        (e.channels as readonly Channel[])
          .filter((c) => c !== 'IN_APP')
          .map((channel) => ({
            eventCode: e.code,
            label: e.label,
            channel,
            mandatory: e.mandatory,
            isEnabled: e.mandatory ? true : rows.find((r) => r.eventCode === e.code && r.channel === channel)?.isEnabled ?? true,
          })),
      );
    });
  }

  async setPreference(input: PutPreferenceInput, auth: AuthContext) {
    const def = NOTIFICATION_EVENTS[input.eventCode];
    if (input.channel === 'IN_APP') throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'preference-in-app', 'The in-app inbox always receives notifications');
    if (!(def.channels as readonly string[]).includes(input.channel)) throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'preference-channel', `${def.label} is not sent by ${input.channel}`);
    if (def.mandatory && !input.isEnabled) throw new AppError(HttpStatus.UNPROCESSABLE_ENTITY, 'preference-mandatory', `${def.label} cannot be turned off`);
    return this.db.run(this.ctx(auth), (tx) =>
      tx.notificationPreference.upsert({
        where: { tenantId_userId_eventCode_channel: { tenantId: auth.tenantId!, userId: auth.userId, eventCode: input.eventCode, channel: input.channel } },
        update: { isEnabled: input.isEnabled },
        create: { tenantId: auth.tenantId!, userId: auth.userId, eventCode: input.eventCode, channel: input.channel, isEnabled: input.isEnabled },
        select: { eventCode: true, channel: true, isEnabled: true },
      }),
    );
  }
}

