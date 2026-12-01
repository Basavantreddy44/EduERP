'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ADMISSION_STEP_KINDS, PERMISSIONS, admissionStepSchema } from '@eduerp/shared';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { apiErrors, FieldErrors, validate } from '@/lib/form';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages';
import { Icon } from '@/components/Icon';
import { Field, Modal } from '@/components/Modal';
import { EmptyState, PageHeader, SkeletonRows, useToast } from '@/components/ui';
import { useAdmissionOptions } from '@/components/admissions';

interface Step {
  id: string; name: string; kind: string; campusId: string | null; programLevelIds: string[]; maxScore: number | null; passScore: number | null;
  isRequired: boolean; sortOrder: number; isActive: boolean; resultCount: number;
}
const blank = { name: '', kind: 'TEST' as string, campusId: '', programLevelIds: [] as string[], maxScore: '', passScore: '', isRequired: true, sortOrder: '0' };
const num = (v: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(v);

/** Admissions → Admission steps (Phase 23A): the school's own steps before an application is approved. */
export default function AdmissionStepsPage() {
  const { can } = useSession();
  const { t } = useI18n();
  const toast = useToast();
  const { opts } = useAdmissionOptions();
  const canEdit = can(PERMISSIONS.ADM_APPLICATION_DECIDE);
  const [steps, setSteps] = useState<Step[] | null>(null);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Step | null>(null);
  const [f, setF] = useState(blank);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => { api<Step[]>('/admissions/steps').then(setSteps).catch(() => setSteps([])); }, []);
  useEffect(load, [load]);

  const campuses = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of opts?.programs ?? []) m.set(p.campusId, p.campus.name);
    return [...m.entries()].map(([id, name]) => ({ id, name }));
  }, [opts]);
  const levelName = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of opts?.programs ?? []) for (const l of p.levels) m.set(l.id, `${l.name} · ${p.name}`);
    return m;
  }, [opts]);
  const programsShown = (opts?.programs ?? []).filter((p) => !f.campusId || p.campusId === f.campusId);

  function openForm(s: Step | null) {
    setEditing(s);
    setErrors({});
    setFormError(null);
    setF(s ? { name: s.name, kind: s.kind, campusId: s.campusId ?? '', programLevelIds: s.programLevelIds, maxScore: s.maxScore != null ? String(s.maxScore) : '', passScore: s.passScore != null ? String(s.passScore) : '', isRequired: s.isRequired, sortOrder: String(s.sortOrder) } : { ...blank, sortOrder: String((steps?.length ?? 0) + 1) });
    setOpen(true);
  }

  async function save() {
    const body = {
      name: f.name, kind: f.kind, campusId: f.campusId || null, programLevelIds: f.programLevelIds,
      maxScore: f.maxScore === '' ? null : Number(f.maxScore), passScore: f.passScore === '' ? null : Number(f.passScore), isRequired: f.isRequired, sortOrder: Number(f.sortOrder || 0),
    };
    const v = validate(admissionStepSchema, body);
    if (!v.ok) return setErrors({ ...v.errors, ...(v.errors.passScore ? { passScore: t('cfg.st.passBad') } : {}) });
    setBusy(true);
    try {
      if (editing) await api(`/admissions/steps/${editing.id}`, { method: 'PATCH', body: JSON.stringify(v.data) });
      else await api('/admissions/steps', { method: 'POST', body: JSON.stringify(v.data) });
      setOpen(false);
      toast(editing ? t('cfg.st.updated') : t('cfg.st.added', { name: v.data.name }));
      load();
    } catch (e) {
      const { fields, message } = apiErrors(e);
      setErrors(fields);
      setFormError(message);
    } finally {
      setBusy(false);
    }
  }

  async function toggle(s: Step) {
    try {
      await api(`/admissions/steps/${s.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: !s.isActive }) });
      toast(s.isActive ? t('cfg.st.switchedOff', { name: s.name }) : t('cfg.st.switchedOn', { name: s.name }));
      load();
    } catch (e) {
      toast(apiErrors(e).message ?? 'Error', 'bad');
    }
  }

  const toggleLevel = (id: string) => setF((x) => ({ ...x, programLevelIds: x.programLevelIds.includes(id) ? x.programLevelIds.filter((l) => l !== id) : [...x.programLevelIds, id] }));
  const addBtn = canEdit && <button className="btn btn-primary" onClick={() => openForm(null)}><Icon name="plus" /> {t('cfg.st.add')}</button>;

  return (
    <>
      <PageHeader
        eyebrow={t('nav.admissions')}
        title={t('cfg.st.pageTitle')}
        description={t('cfg.st.pageDesc')}
        actions={<><Link className="btn" href="/admissions/applications"><Icon name="clipboard" /> {t('nav.applications')}</Link>{addBtn}</>}
      />
      {steps === null ? (
        <SkeletonRows />
      ) : steps.length === 0 ? (
        <EmptyState icon="clipboard" title={t('cfg.st.emptyTitle')} text={t('cfg.st.emptyText')} action={addBtn || undefined} />
      ) : (
        <div className="step-cards">
          {steps.map((s) => (
            <article key={s.id} className={`card step-card ${s.isActive ? '' : 'off'}`}>
              <header>
                <span className="step-order" aria-hidden>{s.sortOrder}</span>
                <div>
                  <h2>{s.name}</h2>
                  <span className="step-tags">
                    <span className="tag">{t(`cfg.st.kind.${s.kind}` as MessageKey)}</span>
                    {s.isRequired ? <span className="tag gold">{t('cfg.st.required')}</span> : <span className="tag">{t('cfg.st.optional')}</span>}
                    {!s.isActive && <span className="tag">{t('cfg.st.off')}</span>}
                  </span>
                </div>
              </header>
              <dl className="kv compact">
                <div><dt>{t('cfg.st.where')}</dt><dd>{s.campusId ? campuses.find((c) => c.id === s.campusId)?.name ?? '—' : t('cfg.st.allCampuses')}</dd></div>
                <div><dt>{t('cfg.st.classes')}</dt><dd>{s.programLevelIds.length ? s.programLevelIds.map((l) => levelName.get(l) ?? '—').join(', ') : t('cfg.st.allClasses')}</dd></div>
                <div><dt>{t('cfg.st.scoring')}</dt><dd>{s.maxScore != null ? `${t('cfg.st.outOf', { max: num(s.maxScore) })}${s.passScore != null ? ` · ${t('cfg.st.passAt', { p: num(s.passScore) })}` : ''}` : t('cfg.st.noScore')}</dd></div>
                <div><dt>{t('cfg.st.results')}</dt><dd>{s.resultCount}</dd></div>
              </dl>
              {canEdit && (
                <div className="step-card-actions">
                  <button className="btn btn-sm" onClick={() => openForm(s)}><Icon name="edit" size={14} /> {t('common.edit')}</button>
                  <button className="btn btn-sm btn-ghost" onClick={() => toggle(s)}>{s.isActive ? t('cfg.st.switchOff') : t('cfg.st.switchOn')}</button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      <p className="muted small page-note"><Icon name="info" size={14} /> {t('cfg.st.howItWorks')}</p>

      <Modal open={open} onClose={() => setOpen(false)} title={editing ? t('cfg.st.editTitle', { name: editing.name }) : t('cfg.st.add')} subtitle={t('cfg.st.formSub')} onSubmit={save} busy={busy} error={formError} wide>
        <div className="grid-2">
          <Field id="st-name" label={t('cfg.st.name')} error={errors.name}>
            <input id="st-name" value={f.name} maxLength={80} placeholder={t('cfg.st.namePh')} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus />
          </Field>
          <Field id="st-kind" label={t('cfg.st.kind')} error={errors.kind}>
            <select id="st-kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
              {ADMISSION_STEP_KINDS.map((k) => <option key={k} value={k}>{t(`cfg.st.kind.${k}` as MessageKey)}</option>)}
            </select>
          </Field>
          <Field id="st-campus" label={t('cfg.st.where')} error={errors.campusId}>
            <select id="st-campus" value={f.campusId} onChange={(e) => setF({ ...f, campusId: e.target.value, programLevelIds: [] })}>
              <option value="">{t('cfg.st.allCampuses')}</option>
              {campuses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field id="st-order" label={t('cfg.st.order')} error={errors.sortOrder}>
            <input id="st-order" type="number" min={0} max={999} value={f.sortOrder} onChange={(e) => setF({ ...f, sortOrder: e.target.value })} />
          </Field>
        </div>
        <fieldset className="level-picks">
          <legend>{t('cfg.st.classes')} <span className="muted small">— {f.programLevelIds.length ? t('cfg.st.nChosen', { n: f.programLevelIds.length }) : t('cfg.st.allClasses')}</span></legend>
          {programsShown.map((p) => (
            <div key={p.id} className="level-group">
              <span className="level-group-name">{p.name}{!f.campusId && campuses.length > 1 ? ` · ${p.campus.name}` : ''}</span>
              <div className="chip-row">
                {p.levels.map((l) => (
                  <label key={l.id} className={`pick-chip ${f.programLevelIds.includes(l.id) ? 'on' : ''}`}>
                    <input type="checkbox" checked={f.programLevelIds.includes(l.id)} onChange={() => toggleLevel(l.id)} /> {l.name}
                  </label>
                ))}
              </div>
            </div>
          ))}
          {errors.programLevelIds && <span className="err">{errors.programLevelIds}</span>}
        </fieldset>
        <div className="grid-2">
          <Field id="st-max" label={t('cfg.st.maxScore')} hint={t('cfg.st.maxHint')} error={errors.maxScore}>
            <input id="st-max" type="number" min={0} step="0.5" value={f.maxScore} onChange={(e) => setF({ ...f, maxScore: e.target.value, passScore: e.target.value === '' ? '' : f.passScore })} />
          </Field>
          <Field id="st-pass" label={t('cfg.st.passScore')} hint={t('cfg.st.passHint')} error={errors.passScore}>
            <input id="st-pass" type="number" min={0} step="0.5" value={f.passScore} disabled={f.maxScore === ''} onChange={(e) => setF({ ...f, passScore: e.target.value })} />
          </Field>
        </div>
        <label className="check-line">
          <input type="checkbox" checked={f.isRequired} onChange={(e) => setF({ ...f, isRequired: e.target.checked })} />
          <span>{t('cfg.st.requiredLong')}</span>
        </label>
      </Modal>
    </>
  );
}
