'use client';

import { KeyboardEvent, useState } from 'react';
import { STEP_RESULTS, stepResultSchema } from '@eduerp/shared';
import { api } from '@/lib/api';
import { apiErrors, FieldErrors, validate } from '@/lib/form';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages';
import { Icon } from './Icon';
import { Field } from './Modal';
import { todayIST, useDay } from './admissions';

export interface StepView {
  step: { id: string; name: string; kind: string; maxScore: number | null; passScore: number | null; isRequired: boolean; isActive: boolean };
  result: { result: 'PASSED' | 'NOT_PASSED' | 'ABSENT'; score: number | null; heldOn: string; remarks: string | null } | null;
}

const num = (v: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(v);
/** Enter inside the panel must not submit the surrounding dialog form. */
const noEnter = (e: KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };

/**
 * Admission steps on an application (Phase 23A): each step's result, and recording a result. It sits
 * inside the application dialog's form, so it uses buttons, not a nested form.
 */
export function StepsPanel({ applicationId, steps, canRecord, onSaved }: { applicationId: string; steps: StepView[]; canRecord: boolean; onSaved: () => void }) {
  const { t } = useI18n();
  const day = useDay();
  const [open, setOpen] = useState<StepView | null>(null);
  const [f, setF] = useState({ result: 'PASSED' as (typeof STEP_RESULTS)[number], score: '', heldOn: '', remarks: '' });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!steps.length) return null;
  const pending = steps.filter((s) => s.step.isRequired && s.step.isActive && s.result?.result !== 'PASSED');

  function start(s: StepView) {
    setOpen(s);
    setErrors({});
    setMsg(null);
    setF({ result: s.result?.result ?? 'PASSED', score: s.result?.score != null ? String(s.result.score) : '', heldOn: s.result?.heldOn ?? todayIST(), remarks: s.result?.remarks ?? '' });
  }

  const byScore = open && open.step.passScore != null && f.result !== 'ABSENT' && f.score !== '';
  const derived = byScore ? (Number(f.score) >= open!.step.passScore! ? 'PASSED' : 'NOT_PASSED') : null;

  async function save() {
    if (!open) return;
    const v = validate(stepResultSchema, { result: derived ?? f.result, score: f.result === 'ABSENT' || f.score === '' ? null : Number(f.score), heldOn: f.heldOn, remarks: f.remarks.trim() || null });
    if (!v.ok) return setErrors(v.errors);
    if (open.step.maxScore != null && f.result !== 'ABSENT' && f.score === '') return setErrors({ score: t('cfg.st.scoreNeeded', { max: num(open.step.maxScore) }) });
    setBusy(true);
    try {
      await api(`/admissions/applications/${applicationId}/steps/${open.step.id}`, { method: 'PUT', body: JSON.stringify(v.data) });
      setOpen(null);
      onSaved();
    } catch (e) {
      const { fields, message } = apiErrors(e);
      setErrors(fields);
      setMsg(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="steps-panel" aria-labelledby="steps-title">
      <h3 id="steps-title" className="form-section"><Icon name="clipboard" size={16} /> {t('cfg.st.title')}</h3>
      {pending.length > 0 && <p className="note-warn small"><Icon name="info" size={15} /> {t('cfg.st.pending', { names: pending.map((s) => s.step.name).join(', ') })}</p>}
      <ul className="step-list">
        {steps.map((s) => (
          <li key={s.step.id} className={`step-item ${s.result ? `r-${s.result.result.toLowerCase()}` : ''}`}>
            <div className="step-main">
              <strong>{s.step.name}</strong>
              <span className="step-tags">
                <span className="tag">{t(`cfg.st.kind.${s.step.kind}` as MessageKey)}</span>
                {s.step.isRequired ? <span className="tag gold">{t('cfg.st.required')}</span> : <span className="tag">{t('cfg.st.optional')}</span>}
                {!s.step.isActive && <span className="tag">{t('cfg.st.off')}</span>}
              </span>
              {s.result ? (
                <span className="sub-line">
                  <span className={`step-result ${s.result.result.toLowerCase()}`}>{t(`cfg.st.res.${s.result.result}` as MessageKey)}</span>
                  {s.result.score != null && <> · {t('cfg.st.scoreOf', { s: num(s.result.score), max: num(s.step.maxScore ?? 0) })}</>}
                  {' · '}{day(s.result.heldOn)}{s.result.remarks ? ` · ${s.result.remarks}` : ''}
                </span>
              ) : (
                <span className="sub-line muted">{t('cfg.st.notYet')}{s.step.maxScore != null ? ` · ${t('cfg.st.outOf', { max: num(s.step.maxScore) })}${s.step.passScore != null ? `, ${t('cfg.st.passAt', { p: num(s.step.passScore) })}` : ''}` : ''}</span>
              )}
            </div>
            {canRecord && s.step.isActive && open?.step.id !== s.step.id && (
              <button type="button" className="btn btn-sm" onClick={() => start(s)}>{s.result ? t('cfg.st.change') : t('cfg.st.record')}</button>
            )}
          </li>
        ))}
      </ul>

      {open && (
        <div className="subform step-form" role="group" aria-label={t('cfg.st.recordFor', { name: open.step.name })} onKeyDown={noEnter}>
          <p className="step-form-title"><strong>{t('cfg.st.recordFor', { name: open.step.name })}</strong></p>
          {msg && <p className="err">{msg}</p>}
          <div className="grid-2">
            <Field id="sr-result" label={t('cfg.st.result')} error={errors.result}>
              <div className="segmented" role="radiogroup" aria-label={t('cfg.st.result')}>
                {STEP_RESULTS.map((r) => (
                  <button key={r} type="button" role="radio" aria-checked={(derived ?? f.result) === r} className={(derived ?? f.result) === r ? 'on' : ''} disabled={!!derived && r !== 'ABSENT'} onClick={() => setF({ ...f, result: r, score: r === 'ABSENT' ? '' : f.score })}>
                    {t(`cfg.st.res.${r}` as MessageKey)}
                  </button>
                ))}
              </div>
            </Field>
            {open.step.maxScore != null && f.result !== 'ABSENT' && (
              <Field id="sr-score" label={t('cfg.st.score', { max: num(open.step.maxScore) })} error={errors.score} hint={open.step.passScore != null ? t('cfg.st.followsPass', { p: num(open.step.passScore) }) : undefined}>
                <input id="sr-score" type="number" inputMode="decimal" min={0} max={open.step.maxScore} step="0.5" value={f.score} onChange={(e) => setF({ ...f, score: e.target.value })} />
              </Field>
            )}
            <Field id="sr-date" label={t('cfg.st.heldOn')} error={errors.heldOn}>
              <input id="sr-date" type="date" max={todayIST()} value={f.heldOn} onChange={(e) => setF({ ...f, heldOn: e.target.value })} />
            </Field>
            <Field id="sr-remarks" label={t('cfg.st.remarks')} error={errors.remarks}>
              <input id="sr-remarks" maxLength={300} value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} />
            </Field>
          </div>
          <div className="step-form-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(null)}>{t('common.cancel')}</button>
            <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={busy}>{busy ? t('common.saving') : t('cfg.st.saveResult')}</button>
          </div>
        </div>
      )}
    </section>
  );
}
