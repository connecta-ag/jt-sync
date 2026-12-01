// VS5 alerts: one generic JSON webhook, the four triggers, a test alert and the last delivery.
import { CheckCircle2, Send, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AlertConfigView, AlertTriggers } from '../../server/api-types.ts';
import { useAlertConfig, useSaveAlerts, useTestAlert } from './api.ts';
import { fmtDateTime } from './format.ts';
import { Button, Card, CardHeader, CheckboxField, Disclosure, FormField, Input, Notice, PageHeader, Skeleton, StatusText, Switch } from './ui.tsx';

const triggerLabels: Record<keyof AlertTriggers, { label: string; hint: string }> = {
  pause: { label: 'Flow paused', hint: 'A flow pause (also a loop breaker) or the global pause' },
  stale: { label: 'Stale cycle or unit failure', hint: 'No completed cycle within max(4 × poll interval, 4 min), a failed unit or a flow error' },
  hold: { label: 'New held field or intake hold', hint: 'Once per held field, record hold or intake hold until it is resolved' },
  rateLimit: { label: 'Rate-limit / error burst', hint: '5 or more HTTP 429, or 5 or more server errors or timeouts, within 10 minutes' }
};
const message = (error: unknown) => error instanceof Error ? error.message : null;
const payloadExample = `{
  "event": "alert",            // alert | recovery | test
  "severity": "warning",       // info | warning | critical
  "flow": "mobile-app",
  "trigger": "pause",
  "summary": "Flow mobile-app paused: …",
  "url": "${typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'https://jt-sync.example.com'}/flows/mobile-app",
  "at": "2026-11-30T12:00:00.000Z",
  "text": "[JT Sync] Warning: Flow mobile-app paused: …"
}`;

function Settings({ view }: { view: AlertConfigView }) {
  const save = useSaveAlerts(), test = useTestAlert();
  const [enabled, setEnabled] = useState(view.enabled), [url, setUrl] = useState(''), [clear, setClear] = useState(false);
  const [triggers, setTriggers] = useState<AlertTriggers>(view.triggers);
  useEffect(() => { setEnabled(view.enabled); setTriggers(view.triggers); }, [view.enabled, JSON.stringify(view.triggers)]);
  const dirty = enabled !== view.enabled || !!url.trim() || clear || JSON.stringify(triggers) !== JSON.stringify(view.triggers);
  const submit = () => save.mutate({ enabled, triggers, ...(url.trim() ? { webhookUrl: url.trim() } : clear ? { webhookUrl: '' } : {}) },
    { onSuccess: () => { setUrl(''); setClear(false); } });
  const last = view.lastDelivery;
  return (
    <div className="grid items-start gap-5 lg:grid-cols-3">
      <Card className="lg:col-span-2">
        <CardHeader title="Webhook alerts" aside={<StatusText tone={view.enabled ? 'green' : 'slate'}>{view.enabled ? 'Enabled' : 'Disabled'}</StatusText>} />
        <form onSubmit={event => { event.preventDefault(); if (dirty && !save.isPending) submit(); }}>
          <div className="divide-y divide-line-subtle">
            <div className="flex items-start justify-between gap-6 px-5 py-4">
              <label htmlFor="send-alerts" className="min-w-0 cursor-pointer">
                <span className="block text-sm leading-5 font-medium">Send alerts</span>
                <span className="block text-label text-fg-muted">Checked every 60 seconds by the UI service</span>
              </label>
              <Switch id="send-alerts" checked={enabled} onChange={value => { setEnabled(value); save.reset(); }} />
            </div>
            <div className="space-y-3 px-5 py-4">
              <FormField label="Webhook URL" help="HTTPS only. One generic JSON POST per event, usable by Slack, Mattermost, Teams workflows, ntfy or any webhook bridge. Jira and Trello addresses are refused. The saved URL is never shown again.">
                {field => <Input {...field} mono value={url} onChange={event => { setUrl(event.target.value); setClear(false); save.reset(); }} type="url" inputMode="url" spellCheck={false} autoComplete="off"
                  placeholder={view.webhookUrlMasked ? `Saved: ${view.webhookUrlMasked} (type a new URL to replace it)` : 'https://hooks.example.com/…'} className="w-full" />}
              </FormField>
              {view.hasWebhookUrl && (
                <CheckboxField label="Remove the saved URL" description="Switches alerts off" checked={clear}
                  onChange={checked => { setClear(checked); if (checked) { setUrl(''); setEnabled(false); } save.reset(); }} />
              )}
            </div>
            <div className="px-5 py-4"><fieldset className="space-y-3.5">
              <legend className="mb-3.5 text-sm leading-5 font-medium">Triggers</legend>
              {(Object.keys(triggerLabels) as (keyof AlertTriggers)[]).map(key => (
                <CheckboxField key={key} label={triggerLabels[key].label} description={triggerLabels[key].hint} checked={triggers[key]}
                  onChange={checked => { setTriggers({ ...triggers, [key]: checked }); save.reset(); }} />
              ))}
              <p className="text-xs text-fg-muted">Each condition alerts once and sends one recovery when it clears.</p>
            </fieldset></div>
          </div>
          {(save.error || (save.isSuccess && !dirty) || test.data || test.error) && (
            <div className="space-y-2 border-t border-line-subtle px-5 py-4">
              {save.error && <Notice tone="red">{message(save.error)}</Notice>}
              {save.isSuccess && !dirty && <Notice tone="green" icon={CheckCircle2}>Settings saved.</Notice>}
              {test.data && <Notice tone={test.data.ok ? 'green' : 'red'} icon={test.data.ok ? CheckCircle2 : XCircle}>
                {test.data.ok ? `Test alert delivered (HTTP ${test.data.status}).` : `Test alert failed: ${test.data.error ?? `HTTP ${test.data.status}`}`}
              </Notice>}
              {test.error && <Notice tone="red">{message(test.error)}</Notice>}
            </div>)}
          <div className="flex flex-wrap justify-end gap-2 rounded-b-xl border-t border-line-subtle bg-surface-subtle px-5 py-3.5">
            <Button icon={Send} onClick={() => test.mutate()} disabled={!view.hasWebhookUrl || test.isPending || !!url.trim() || clear}
              title={!!url.trim() || clear ? 'Save your URL change first' : view.hasWebhookUrl ? undefined : 'Save a webhook URL first'}>
              {test.isPending ? 'Sending…' : 'Send test alert'}
            </Button>
            <Button type="submit" variant="primary" disabled={!dirty || save.isPending}>{save.isPending ? 'Saving…' : 'Save settings'}</Button>
          </div>
        </form>
      </Card>
      <div className="space-y-5">
        <Card>
          <CardHeader title="Last delivery" />
          <div className="space-y-2 px-5 py-4 text-sm">
            {!last ? <p className="text-fg-muted">Nothing sent since the UI service started.</p> : <>
              <StatusText tone={last.ok ? 'green' : 'red'}>{last.ok ? `Delivered · HTTP ${last.status}` : 'Failed'}</StatusText>
              <p>{last.event} · {last.trigger}{last.flow ? ` · ${last.flow}` : ''}</p>
              <p className="text-xs text-fg-muted">{fmtDateTime(last.at)} to {last.host}</p>
              {last.error && <p className="text-xs text-red-700 dark:text-red-300">{last.error}</p>}
            </>}
            <p className="border-t border-line-subtle pt-3 text-xs text-fg-muted">Every delivery is logged in the journal: <code className="font-mono whitespace-nowrap">journalctl -u jt-sync-ui.service</code></p>
          </div>
        </Card>
        <Disclosure variant="card" summary={<span className="text-sm font-semibold">Payload example</span>}>
          <pre className="overflow-x-auto rounded-b-xl bg-surface-subtle px-5 py-4 font-mono text-xs leading-relaxed text-fg-secondary">{payloadExample}</pre>
        </Disclosure>
      </div>
    </div>
  );
}

export function AlertsPage() {
  const config = useAlertConfig();
  return (
    <div className="space-y-6">
      <PageHeader title="Alerts" subtitle="Pauses, stale cycles, new holds and 429 bursts to one webhook" />
      {config.isPending ? <Skeleton className="h-80" /> : !config.data ? <Notice tone="red">Could not read the alert settings: {message(config.error)}</Notice> : <Settings view={config.data} />}
    </div>
  );
}
