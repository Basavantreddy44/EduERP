'use client';

import { KeyboardEvent, useCallback, useEffect, useState } from 'react';
import { changeAdminEmailSchema } from '@eduerp/shared';
import { api } from '@/lib/api';
import { apiErrors, FieldErrors, validate } from '@/lib/form';
import { Icon } from './Icon';
import { Field } from './Modal';
import { useToast } from './ui';

interface Admin { userId: string; fullName: string; email: string | null; hasPassword: boolean; status: string; lastLoginAt: string | null; locked: boolean; scope: string }

const noEnter = (e: KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };
const when = (d: string | null) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Never');

/**
 * Platform → institution → Administrators (Phase 23A): send a password link or change the sign-in email
 * of a school's administrator. The platform never sees or sets a password. Platform screens are in English.
 * It sits inside the Manage dialog's form, so it uses buttons, not a nested form.
 */
export function PlatformAdmins({ tenantId, canChange }: { tenantId: string; canChange: boolean }) {
  const toast = useToast();
  const [admins, setAdmins] = useState<Admin[] | null>(null);
  const [changing, setChanging] = useState<Admin | null>(null);
  const [f, setF] = useState({ email: '', reason: '' });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => { api<Admin[]>(`/platform/tenants/${tenantId}/admins`).then(setAdmins).catch(() => setAdmins([])); }, [tenantId]);
  useEffect(load, [load]);

  async function sendLink(a: Admin) {
    if (!window.confirm(`Email ${a.fullName} a link to ${a.hasPassword ? 'reset' : 'set'} their password at ${a.email}?`)) return;
    setBusy(a.userId);
    try {
      const r = await api<{ kind: string; email: string }>(`/platform/tenants/${tenantId}/admins/${a.userId}/password-link`, { method: 'POST', body: '{}' });
      toast(`${r.kind === 'RESET' ? 'Password reset' : 'Set-up'} link sent to ${r.email}`);
    } catch (e) {
      toast(apiErrors(e).message ?? 'Could not send the link', 'bad');
    } finally {
      setBusy(null);
    }
  }

  async function changeEmail() {
    if (!changing) return;
    const v = validate(changeAdminEmailSchema, f);
    if (!v.ok) return setErrors(v.errors);
    setBusy(changing.userId);
    try {
      await api(`/platform/tenants/${tenantId}/admins/${changing.userId}/email`, { method: 'PATCH', body: JSON.stringify(v.data) });
      toast(`Email changed to ${v.data.email}; a password link was sent there`);
      setChanging(null);
      load();
    } catch (e) {
      const { fields, message } = apiErrors(e);
      setErrors({ ...fields, ...(message ? { form: message } : {}) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <h3 className="section-title">Administrators</h3>
      <p className="muted small">For an administrator who cannot sign in. EduERP staff never see or type a school user&apos;s password: the person always chooses it from the emailed link. Every action is kept in the institution&apos;s audit log.</p>
      {admins === null ? (
        <div className="skeleton-wrap"><div className="skeleton" /></div>
      ) : admins.length === 0 ? (
        <p className="note-warn small"><Icon name="alert" size={15} /> This institution has no active administrator.</p>
      ) : (
        <ul className="admin-list">
          {admins.map((a) => (
            <li key={a.userId} className="admin-item">
              <div className="admin-main">
                <strong>{a.fullName}</strong>
                <span className="small">{a.email ?? <span className="muted">No email</span>}</span>
                <span className="sub-line muted">
                  {a.scope === 'ALL' ? 'All campuses' : a.scope} · Last sign-in: {when(a.lastLoginAt)}
                  {!a.hasPassword && ' · Password not set yet'}{a.locked && ' · Locked after wrong passwords'}{a.status !== 'ACTIVE' && ` · ${a.status.toLowerCase()}`}
                </span>
              </div>
              {canChange && changing?.userId !== a.userId && (
                <div className="admin-actions">
                  <button type="button" className="btn btn-sm" disabled={!a.email || busy === a.userId} onClick={() => sendLink(a)}><Icon name="mail" size={14} /> {a.hasPassword ? 'Send reset link' : 'Send set-up link'}</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => { setChanging(a); setF({ email: '', reason: '' }); setErrors({}); }}>Change email</button>
                </div>
              )}
              {changing?.userId === a.userId && (
                <div className="subform admin-email-form" role="group" aria-label={`Change the email of ${a.fullName}`} onKeyDown={noEnter}>
                  <p className="small">Only when the old address can no longer be used. {a.fullName} is signed out everywhere, gets a password link at the new address, and a notice at the old one. Not possible for a person who also works in another institution.</p>
                  {errors.form && <p className="err">{errors.form}</p>}
                  <div className="grid-2">
                    <Field id="ae-email" label="New email" error={errors.email}>
                      <input id="ae-email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} autoFocus />
                    </Field>
                    <Field id="ae-reason" label="Reason (kept in the audit log)" error={errors.reason}>
                      <input id="ae-reason" value={f.reason} maxLength={300} onChange={(e) => setF({ ...f, reason: e.target.value })} />
                    </Field>
                  </div>
                  <div className="step-form-actions">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChanging(null)}>Cancel</button>
                    <button type="button" className="btn btn-primary btn-sm" disabled={busy === a.userId} onClick={changeEmail}>{busy === a.userId ? 'Saving…' : 'Change email'}</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
