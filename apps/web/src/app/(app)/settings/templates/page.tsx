'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PERMISSIONS, SAMPLE_VARS, renderTemplate, unknownPlaceholders } from '@eduerp/shared';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { apiErrors, FieldErrors } from '@/lib/form';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages';
import { Icon } from '@/components/Icon';
import { PageHeader, SkeletonRows, useToast } from '@/components/ui';

interface Text { channel: 'IN_APP' | 'EMAIL'; language: 'en' | 'kn'; standard: { subject: string | null; body: string }; own: { subject: string | null; body: string; updatedAt: string } | null }
interface Msg { eventCode: string; label: string; variables: string[]; parentEmail: boolean; mandatory: boolean; texts: Text[] }

const keyOf = (x: { channel: string; language: string }) => `${x.channel}/${x.language}`;

/** Settings → Message templates (Phase 23A): the school's own wording of every message EduERP sends. */
export default function MessageTemplatesPage() {
  const { can } = useSession();
  const { t } = useI18n();
  const toast = useToast();
  const canEdit = can(PERMISSIONS.ORG_SETTINGS_UPDATE);
  const [list, setList] = useState<Msg[] | null>(null);
  const [code, setCode] = useState<string>('');
  const [tab, setTab] = useState<string>('');
  const [draft, setDraft] = useState({ subject: '', body: '' });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async (keep?: { code: string; tab: string }) => {
    const l = await api<Msg[]>('/notifications/templates').catch(() => [] as Msg[]);
    // Parent emails first: they are the ones schools most often reword.
    l.sort((a, b) => Number(b.parentEmail) - Number(a.parentEmail));
    setList(l);
    const m = l.find((x) => x.eventCode === (keep?.code ?? code)) ?? l[0];
    if (m) pick(m, keep?.tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { void load(); }, [load]);

  function pick(m: Msg, wanted?: string) {
    setCode(m.eventCode);
    const tx = m.texts.find((x) => keyOf(x) === wanted) ?? m.texts[0]!;
    setTab(keyOf(tx));
    setDraft({ subject: tx.own?.subject ?? tx.standard.subject ?? '', body: tx.own?.body ?? tx.standard.body });
    setErrors({});
  }

  const msg = list?.find((m) => m.eventCode === code);
  const text = msg?.texts.find((x) => keyOf(x) === tab);
  const name = (m: Msg) => t(`cfg.tp.ev.${m.eventCode}` as MessageKey);
  const changed = text ? draft.subject !== (text.own?.subject ?? text.standard.subject ?? '') || draft.body !== (text.own?.body ?? text.standard.body) : false;
  const unknown = useMemo(() => (msg ? unknownPlaceholders(`${draft.subject} ${draft.body}`, msg.variables) : []), [msg, draft]);
  const preview = useMemo(() => ({ subject: renderTemplate(draft.subject, SAMPLE_VARS), body: renderTemplate(draft.body, SAMPLE_VARS) }), [draft]);

  function insert(v: string) {
    const el = bodyRef.current;
    const token = `{{${v}}}`;
    if (!el) return setDraft((d) => ({ ...d, body: d.body + token }));
    const s = el.selectionStart ?? draft.body.length;
    const e = el.selectionEnd ?? s;
    const body = draft.body.slice(0, s) + token + draft.body.slice(e);
    setDraft((d) => ({ ...d, body }));
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(s + token.length, s + token.length); });
  }

  async function save() {
    if (!msg || !text) return;
    if (unknown.length) return setErrors({ body: t('cfg.tp.unknown', { list: unknown.map((u) => `{{${u}}}`).join(', ') }) });
    if (!draft.body.trim()) return setErrors({ body: t('cfg.tp.bodyNeeded') });
    if (text.channel === 'EMAIL' && !draft.subject.trim()) return setErrors({ subject: t('cfg.tp.subjectNeeded') });
    setBusy(true);
    try {
      await api(`/notifications/templates/${msg.eventCode}/${text.channel}/${text.language}`, { method: 'PUT', body: JSON.stringify({ subject: draft.subject.trim() || null, body: draft.body }) });
      toast(t('cfg.tp.saved'));
      await load({ code: msg.eventCode, tab });
    } catch (e) {
      const { fields, message } = apiErrors(e);
      setErrors({ ...fields, ...(message ? { body: message } : {}) });
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    if (!msg || !text || !window.confirm(t('cfg.tp.resetConfirm'))) return;
    setBusy(true);
    try {
      await api(`/notifications/templates/${msg.eventCode}/${text.channel}/${text.language}/reset`, { method: 'POST', body: '{}' });
      toast(t('cfg.tp.resetDone'));
      await load({ code: msg.eventCode, tab });
    } catch (e) {
      toast(apiErrors(e).message ?? 'Error', 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader eyebrow={t('nav.setup')} title={t('cfg.tp.title')} description={t('cfg.tp.desc')} />
      {!list ? (
        <SkeletonRows rows={6} />
      ) : (
        <div className="tpl-layout">
          <nav className="tpl-list" aria-label={t('cfg.tp.listLabel')}>
            <label className="tpl-pick-mobile">
              <span className="sr-only">{t('cfg.tp.listLabel')}</span>
              <select className="input" value={code} onChange={(e) => { const m = list.find((x) => x.eventCode === e.target.value); if (m) pick(m); }}>
                {list.map((m) => <option key={m.eventCode} value={m.eventCode}>{name(m)}{m.texts.some((x) => x.own) ? ` — ${t('cfg.tp.ownShort')}` : ''}</option>)}
              </select>
            </label>
            <ul>
              {list.map((m, i) => (
                <li key={m.eventCode}>
                  {(i === 0 || m.parentEmail !== list[i - 1]!.parentEmail) && <span className="tpl-group">{m.parentEmail ? t('cfg.tp.groupParents') : t('cfg.tp.groupApp')}</span>}
                  <button type="button" className={m.eventCode === code ? 'on' : ''} aria-current={m.eventCode === code ? 'true' : undefined} onClick={() => pick(m)}>
                    <span>{name(m)}</span>
                    {m.texts.some((x) => x.own) && <span className="tag gold">{t('cfg.tp.ownShort')}</span>}
                  </button>
                </li>
              ))}
            </ul>
          </nav>

          {msg && text && (
            <section className="card tpl-editor" aria-labelledby="tpl-title">
              <header className="tpl-head">
                <div>
                  <h2 id="tpl-title">{name(msg)}</h2>
                  <p className="muted small">{msg.parentEmail ? t('cfg.tp.parentHint') : t('cfg.tp.appHint')}</p>
                </div>
                {text.own ? <span className="tag gold">{t('cfg.tp.own')}</span> : <span className="tag">{t('cfg.tp.standard')}</span>}
              </header>

              <div className="tabs scroll" role="tablist" aria-label={t('cfg.tp.versions')}>
                {msg.texts.map((x) => (
                  <button key={keyOf(x)} role="tab" aria-selected={keyOf(x) === tab} className={keyOf(x) === tab ? 'on' : ''} onClick={() => pick(msg, keyOf(x))}>
                    {t(`cfg.tp.ch.${x.channel}` as MessageKey)} · {x.language === 'kn' ? 'ಕನ್ನಡ' : 'English'}{x.own ? ' •' : ''}
                  </button>
                ))}
                <span className="tab-soon" title={t('cfg.tp.soonHint')}><Icon name="clock" size={13} /> SMS / WhatsApp — {t('common.comingSoon')}</span>
              </div>

              <div className="field">
                <label htmlFor="tp-subject">{text.channel === 'EMAIL' ? t('cfg.tp.subject') : t('cfg.tp.heading')}</label>
                <input id="tp-subject" lang={text.language} maxLength={200} value={draft.subject} disabled={!canEdit} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} />
                {errors.subject && <span className="err">{errors.subject}</span>}
              </div>
              <div className="field">
                <label htmlFor="tp-body">{t('cfg.tp.body')}</label>
                <textarea id="tp-body" ref={bodyRef} lang={text.language} rows={text.channel === 'EMAIL' ? 9 : 4} maxLength={4000} value={draft.body} disabled={!canEdit} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
                {(errors.body || unknown.length > 0) && <span className="err">{errors.body ?? t('cfg.tp.unknown', { list: unknown.map((u) => `{{${u}}}`).join(', ') })}</span>}
              </div>
              <div className="tpl-vars">
                <span className="small muted">{t('cfg.tp.insert')}</span>
                <div className="chip-row">
                  {msg.variables.map((v) => (
                    <button key={v} type="button" className="chip var-chip" disabled={!canEdit} onClick={() => insert(v)} title={t('cfg.tp.example', { v: SAMPLE_VARS[v] ?? '' })}>{`{{${v}}}`}</button>
                  ))}
                </div>
              </div>

              <div className="tpl-preview" aria-live="polite">
                <span className="section-title first">{t('cfg.tp.preview')}</span>
                <div className={`tpl-sample ${text.channel === 'EMAIL' ? 'email' : 'inapp'}`} lang={text.language}>
                  {preview.subject && <strong>{preview.subject}</strong>}
                  <p>{preview.body}</p>
                </div>
                <p className="muted small">{t('cfg.tp.previewHint')}</p>
              </div>

              {canEdit && (
                <div className="action-row">
                  <button type="button" className="btn btn-primary" onClick={save} disabled={busy || !changed}>{busy ? t('common.saving') : t('cfg.tp.save')}</button>
                  {changed && <button type="button" className="btn" onClick={() => pick(msg, tab)} disabled={busy}>{t('cfg.tp.undo')}</button>}
                  {text.own && <button type="button" className="btn btn-ghost" onClick={reset} disabled={busy}>{t('cfg.tp.reset')}</button>}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </>
  );
}
