import type { SyncConfig } from './config.ts';
import type { TrelloCard, TrelloCustomField } from './clients/trello.ts';
import type { CycleContext } from './engine.ts';
import { FooterError, type AttachmentLink } from './footer.ts';
import { zonedDate } from './fields/due.ts';

const oneLine = (value: string) => value.replace(/[ \t]*[\r\n]+[ \t]*/g, ' ').replace(/\t/g, ' ');
/** Display-only metadata. Never interprets a name as a person or sends a card field write. */
export function footerFieldLines(config: Pick<SyncConfig, 'footerFields' | 'due'>, definitions: TrelloCustomField[], card: Pick<TrelloCard, 'customFieldItems'>): AttachmentLink[] {
  if (config.footerFields?.length && !Array.isArray(card.customFieldItems)) throw new FooterError('Card custom field values are unreadable; footer held');
  return (config.footerFields ?? []).flatMap(entry => {
    const field = definitions.find(field => field.id === entry.trelloFieldId);
    if (!field) throw new FooterError('Configured footer field definition is missing');
    const item = card.customFieldItems?.find(item => item.idCustomField === field.id);
    if (!item || !item.idValue && (!item.value || !Object.keys(item.value).length)) return [];
    let value: string | undefined;
    if (field.type === 'list') {
      value = field.options?.find(option => option.id === item.idValue)?.value.text;
      if (value === undefined) throw new FooterError('Footer field dropdown option is missing');
    } else if (field.type === 'checkbox') {
      if (!['true', 'false'].includes(item.value?.checked ?? '')) throw new FooterError('Footer field checkbox value is unreadable');
      value = item.value!.checked === 'true' ? 'yes' : 'no';
    } else if (field.type === 'date') {
      const date = item.value?.date;
      if (date === '') return [];
      if (typeof date !== 'string' || !Number.isFinite(Date.parse(date))) throw new FooterError('Footer field date is unreadable');
      value = zonedDate(date, config.due?.timeZone ?? 'UTC');
    } else if (field.type === 'text' || field.type === 'number') value = item.value?.[field.type];
    if (typeof value !== 'string') throw new FooterError('Footer field value is unreadable');
    value = oneLine(value);
    return value.trim() ? [{name: `${oneLine(entry.label ?? field.name).trim()}: ${value}`, url: '', field: true}] : [];
  });
}
const definitions = new WeakMap<CycleContext, Promise<TrelloCustomField[]>>();
export async function footerFieldsOf(c: CycleContext, card: TrelloCard): Promise<AttachmentLink[]> {
  if (!c.config.footerFields?.length) return [];
  let fields = definitions.get(c);
  if (!fields) definitions.set(c, fields = c.runtime.trello!.customFields());
  return footerFieldLines(c.config, await fields, card);
}
