// Report a problem: from the account sheet (any build or none) or from a
// failed build (that build preselected). The build ID goes with the report.
import React, { useState } from 'react';
import { BackHeader, Body, Footer, Messages } from '../components/Chrome';
import type { DesignEngineerActions, DesignEngineerState } from '../hooks/useDesignEngineer';

type Props = { state: DesignEngineerState; actions: DesignEngineerActions };

function when(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' +
    d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

const STATUS: Record<string, string> = { completed: 'Done', failed: 'Failed', cancelled: 'Cancelled', running: 'Running', queued: 'Queued' };

export function Report({ state, actions }: Props) {
  const preset = (state.route.params?.jobId as string | null) || null;
  const builds = (state.billingHistory?.builds || []).slice(0, 15);
  const [jobId, setJobId] = useState<string>(preset || '');
  const [message, setMessage] = useState('');
  const sending = state.busy === 'report';
  const text = message.trim();
  return (
    <>
      <BackHeader onBack={actions.back} showLabel />
      <Body className="scroll">
        <h3>Report a problem</h3>
        <p className="lede">Tell us what went wrong. If it's about a build, pick it so we can look at exactly that run.</p>
        <Messages error={state.error} notice={state.notice} onDismiss={actions.dismissError} />
        <form id="report" className="form" onSubmit={(e) => { e.preventDefault(); if (text) void actions.sendReport(text, jobId || null); }}>
          <label className="field">
            <span className="field-label">Build <span>Optional</span></span>
            <select className="input" value={jobId} onChange={(e) => setJobId(e.target.value)} disabled={sending}>
              <option value="">Not about a specific build</option>
              {preset && !builds.some((b) => b.jobId === preset) && <option value={preset}>This build ({preset.slice(0, 8).toUpperCase()})</option>}
              {builds.map((b) => (
                <option key={b.jobId} value={b.jobId}>
                  {[b.projectName || 'Build', STATUS[b.status] || b.status, when(b.createdAt)].filter(Boolean).join(' · ')}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">What happened?</span>
            <textarea className="input textarea report-text" rows={6} maxLength={2000} value={message} disabled={sending}
              placeholder="For example: the build finished but the Cart screen is blank."
              onChange={(e) => setMessage(e.target.value)} />
          </label>
          {jobId && <p className="hint mono thin">Build ID {jobId}</p>}
        </form>
      </Body>
      <Footer>
        <button type="submit" form="report" className="btn btn-primary" disabled={!text || sending}>{sending ? 'Sending…' : 'Send report'}</button>
        <button type="button" className="btn btn-ghost" disabled={sending} onClick={actions.back}>Cancel</button>
      </Footer>
    </>
  );
}
