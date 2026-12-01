'use client';

import { useCallback, useEffect, useState } from 'react';
import { ApprovalEntityType, createApprovalRuleSchema } from '@eduerp/shared';
import { api } from '@/lib/api';
import { apiErrors, FieldErrors, validate } from '@/lib/form';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages';
import { Icon } from '@/components/Icon';
import { Field, Modal } from '@/components/Modal';
import { PageHeader, SkeletonRows, useToast } from '@/components/ui';

interface Rule { id: string; campusId: string | null; minAmount: number | null; levelNo: number; role: { id: string; name: string } }
interface TypeRow { entityType: ApprovalEntityType; label: string; alwaysWait: boolean; hasAmount: boolean; withoutRule: 'PROCEED' | 'WAIT'; rules: Rule[] }
interface Data { canSetInstitution: boolean; roles: { id: string; name: string; code: string }[]; campuses: { id: string; name: string }[]; types: TypeRow[] }

/** Areas on the screen, in the order an office thinks of them. */
const AREAS: { key: string; types: ApprovalEntityType[] }[] = [
  { key: 'fees', types: ['CONCESSION', 'REFUND'] },
  { key: 'students', types: ['ATTENDANCE_CORRECTION', 'CERTIFICATE', 'DISCIPLINE_FINE'] },
  { key: 'staff', types: ['LEAVE', 'PAYROLL_RUN', 'STAFF_LOAN'] },
  { key: 'accounts', types: ['VENDOR_BILL', 'VENDOR_PAYMENT', 'ACCOUNT_VOUCHER', 'PERIOD_UNLOCK'] },
  { key: 'store', types: ['PURCHASE_REQUEST', 'PURCHASE_ORDER', 'STOCK_ADJUSTMENT'] },
  { key: 'other', types: ['HOSTEL_DAMAGE', 'LAB_BREAKAGE', 'DEPT_REQUEST'] },
];
const inr = (n: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(n);

/** Settings → Approval workflows (Phase 23A): who approves what, level by level, and what happens with no approver. */
export default function ApprovalWorkflowsPage() {
  const { t } = useI18n();
  const toast = useToast();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<TypeRow | null>(null);
  const [f, setF] = useState({ levelNo: '1', approverRoleId: '', campusId: '', minAmount: '' });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api<Data>('/approvals/workflows').then(setData).catch((e) => setError(apiErrors(e).message ?? t('cfg.ap.loadFailed')));
  }, [t]);
  useEffect(load, [load]);

  const label = (e: ApprovalEntityType) => t(`entity.${e}` as MessageKey);
  const campusName = (id: string | null) => (id ? data?.campuses.find((c) => c.id === id)?.name ?? '—' : t('cfg.ap.allCampuses'));

  function startAdd(row: TypeRow) {
    const next = Math.min(5, (row.rules.reduce((m, r) => Math.max(m, r.levelNo), 0) || 0) + 1);
    setAdding(row);
    setErrors({});
    setFormError(null);
    setF({ levelNo: String(next), approverRoleId: '', campusId: data?.canSetInstitution ? '' : data?.campuses[0]?.id ?? '', minAmount: '' });
  }

  async function addRule() {
    if (!adding) return;
    const v = validate(createApprovalRuleSchema, {
      entityType: adding.entityType, levelNo: Number(f.levelNo), approverRoleId: f.approverRoleId, campusId: f.campusId || null,
      minAmount: adding.hasAmount && f.minAmount !== '' ? Number(f.minAmount) : null,
    });
    if (!v.ok) return setErrors({ ...v.errors, ...(v.errors.approverRoleId ? { approverRoleId: t('cfg.ap.pickRole') } : {}) });
    setBusy(true);
    try {
      await api('/approvals/rules', { method: 'POST', body: JSON.stringify(v.data) });
      setAdding(null);
      toast(t('cfg.ap.added', { what: label(adding.entityType) }));
      load();
    } catch (e) {
      const { fields, message } = apiErrors(e);
      setErrors(fields);
      setFormError(message);
    } finally {
      setBusy(false);
    }
  }

  async function removeRule(row: TypeRow, r: Rule) {
    if (!window.confirm(t('cfg.ap.removeConfirm', { role: r.role.name, what: label(row.entityType) }))) return;
    try {
      await api(`/approvals/rules/${r.id}/deactivate`, { method: 'POST', body: '{}' });
      toast(t('cfg.ap.removed'));
      load();
    } catch (e) {
      toast(apiErrors(e).message ?? 'Error', 'bad');
    }
  }

  async function setWithout(row: TypeRow, withoutRule: 'PROCEED' | 'WAIT') {
    try {
      await api(`/approvals/types/${row.entityType}`, { method: 'PUT', body: JSON.stringify({ withoutRule }) });
      toast(withoutRule === 'WAIT' ? t('cfg.ap.nowWait', { what: label(row.entityType) }) : t('cfg.ap.nowProceed', { what: label(row.entityType) }));
      load();
    } catch (e) {
      toast(apiErrors(e).message ?? 'Error', 'bad');
    }
  }

  return (
    <>
      <PageHeader eyebrow={t('nav.setup')} title={t('cfg.ap.title')} description={t('cfg.ap.desc')} />
      {error && <div className="alert" role="alert"><Icon name="alert" />{error}</div>}
      {!data ? (
        <SkeletonRows rows={6} />
      ) : (
        <>
          <div className="note-info"><Icon name="info" size={15} /> <span>{t('cfg.ap.how')}</span></div>
          {AREAS.map((area) => {
            const rows = area.types.map((e) => data.types.find((x) => x.entityType === e)).filter((x): x is TypeRow => !!x);
            if (!rows.length) return null;
            return (
              <section key={area.key} className="wf-area" aria-labelledby={`wf-${area.key}`}>
                <h2 id={`wf-${area.key}`} className="section-title">{t(`cfg.ap.area.${area.key}` as MessageKey)}</h2>
                <div className="wf-list">
                  {rows.map((row) => {
                    const levels = [...new Set(row.rules.map((r) => r.levelNo))].sort((a, b) => a - b);
                    return (
                      <article key={row.entityType} className="card wf-card">
                        <header className="wf-head">
                          <div>
                            <h3>{label(row.entityType)}</h3>
                            <p className="muted small">
                              {levels.length
                                ? t('cfg.ap.route', { n: levels.length })
                                : row.alwaysWait || row.withoutRule === 'WAIT' ? t('cfg.ap.noneWaits') : t('cfg.ap.noneProceeds')}
                            </p>
                          </div>
                          <div className="wf-without">
                            {row.alwaysWait ? (
                              <span className="tag gold" title={t('cfg.ap.alwaysWaitHint')}><Icon name="lock" size={12} /> {t('cfg.ap.alwaysWait')}</span>
                            ) : (
                              <label className="wf-select">
                                <span className="small muted">{t('cfg.ap.withoutLabel')}</span>
                                <select className="input" value={row.withoutRule} onChange={(e) => setWithout(row, e.target.value as 'PROCEED' | 'WAIT')} disabled={!data.canSetInstitution} aria-label={`${t('cfg.ap.withoutLabel')} — ${label(row.entityType)}`}>
                                  <option value="PROCEED">{t('cfg.ap.proceed')}</option>
                                  <option value="WAIT">{t('cfg.ap.wait')}</option>
                                </select>
                              </label>
                            )}
                          </div>
                        </header>
                        {row.rules.length > 0 && (
                          <ol className="wf-levels">
                            {levels.map((lv) => (
                              <li key={lv}>
                                <span className="wf-level-no" aria-label={t('cfg.ap.level', { n: lv })}>{lv}</span>
                                <div className="wf-level-rules">
                                  {row.rules.filter((r) => r.levelNo === lv).map((r) => (
                                    <span key={r.id} className="wf-rule">
                                      <strong>{r.role.name}</strong>
                                      <span className="muted small">{campusName(r.campusId)}{r.minAmount != null ? ` · ${t('cfg.ap.fromAmount', { v: inr(r.minAmount) })}` : ''}</span>
                                      <button type="button" className="btn btn-ghost icon-btn btn-sm" onClick={() => removeRule(row, r)} aria-label={t('cfg.ap.remove', { role: r.role.name })}><Icon name="x" size={14} /></button>
                                    </span>
                                  ))}
                                </div>
                              </li>
                            ))}
                          </ol>
                        )}
                        <button type="button" className="btn btn-sm wf-add" onClick={() => startAdd(row)}><Icon name="plus" size={14} /> {t('cfg.ap.add')}</button>
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </>
      )}

      <Modal open={!!adding} onClose={() => setAdding(null)} title={adding ? t('cfg.ap.addTitle', { what: label(adding.entityType) }) : ''} subtitle={t('cfg.ap.addSub')} onSubmit={addRule} busy={busy} error={formError} submitLabel={t('cfg.ap.addGo')}>
        {adding && data && (
          <div className="grid-2">
            <Field id="wf-level" label={t('cfg.ap.levelLabel')} hint={t('cfg.ap.levelHint')} error={errors.levelNo}>
              <select id="wf-level" value={f.levelNo} onChange={(e) => setF({ ...f, levelNo: e.target.value })}>
                {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{t('cfg.ap.level', { n })}</option>)}
              </select>
            </Field>
            <Field id="wf-role" label={t('cfg.ap.role')} error={errors.approverRoleId}>
              <select id="wf-role" value={f.approverRoleId} onChange={(e) => setF({ ...f, approverRoleId: e.target.value })}>
                <option value="">{t('cfg.ap.pickRole')}</option>
                {data.roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </Field>
            <Field id="wf-campus" label={t('cfg.ap.campus')} error={errors.campusId}>
              <select id="wf-campus" value={f.campusId} onChange={(e) => setF({ ...f, campusId: e.target.value })}>
                {data.canSetInstitution && <option value="">{t('cfg.ap.allCampuses')}</option>}
                {data.campuses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            {adding.hasAmount && (
              <Field id="wf-min" label={t('cfg.ap.minAmount')} hint={t('cfg.ap.minHint')} error={errors.minAmount}>
                <input id="wf-min" type="number" min={0} step="1" inputMode="numeric" value={f.minAmount} onChange={(e) => setF({ ...f, minAmount: e.target.value })} />
              </Field>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}
