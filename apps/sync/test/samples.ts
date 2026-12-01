import type { Adf } from '../footer.ts';

// Shared by unit and live tests: a Jira description and the exact card Markdown it must become.
export const t = (text: string, marks?: {type: string; attrs?: Record<string, unknown>}[]) => ({type: 'text', text, ...(marks ? {marks} : {})});
export const p = (...content: Adf['content']) => ({type: 'paragraph', content});
export const li = (...content: Adf['content']) => ({type: 'listItem', content});
export const link = (href: string) => [{type: 'link', attrs: {href}}];
export const releaseNotes: Adf = {type: 'doc', version: 1, content: [
  {type: 'heading', attrs: {level: 2}, content: [t('Release notes')]},
  {type: 'orderedList', attrs: {order: 1}, content: [li(p(t('Version 2.0 (beta) is out.'))), li(p(t('Fix (see notes).')))]},
  p(t('Read the '), t('guide', link('https://example.com/guide')), t(' or '), t('https://example.com/plain', link('https://example.com/plain')), t(' directly.')),
  {type: 'bulletList', content: [li(p(t('Parent item')), {type: 'bulletList', content: [li(p(t('Child item')))]}), li(p(t('Second parent')))]},
  p(t('Run '), t('pnpm sync status', [{type: 'code'}]), t(' now.'))
]};
export const releaseNotesMarkdown = '## Release notes\n\n1. Version 2.0 (beta) is out.\n2. Fix (see notes).\n\nRead the [guide](https://example.com/guide) or https://example.com/plain directly.\n\n- Parent item\n  - Child item\n- Second parent\n\nRun `pnpm sync status` now.';
