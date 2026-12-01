// The read-only field proposal, pure (no engine, gate or transport): adopt-plan, the CLI and the web UI's
// discovery (which must not bundle the write path) share it.
import { compatibleCustomField } from '../config.ts';
import type { JiraField } from '../clients/jira.ts';
import type { TrelloCustomField } from '../clients/trello.ts';

export const optionName = (option: {name?: string; value?: string}) => option.value ?? option.name;
const fieldName = (name: string) => ({prio: 'priority', 'story points': 'story points'})[name.toLowerCase()] ?? name.toLowerCase();
/** Read-only proposal, with only names and ids in the output. Type and unique-name checks select candidates. */
export function proposeFields(board: TrelloCustomField[], jira: JiraField[]) {
  const ref = (field: {id: string; name: string}) => ({id: field.id, name: field.name});
  return {mappings: board.flatMap(field => {
    const matches = jira.filter(candidate => fieldName(candidate.name) === fieldName(field.name) && compatibleCustomField(field.type, candidate.schema));
    return matches.length === 1 ? [{trello: ref(field), jira: ref(matches[0]), options: (field.options ?? []).map(option => ({trello: {id: option.id, name: option.value.text}, jira: (matches[0].allowedValues ?? []).filter(value => optionName(value) === option.value.text).map(value => ({id: value.id, name: optionName(value)}))}))}] : [];
  }), unmapped: board.filter(field => jira.filter(candidate => fieldName(candidate.name) === fieldName(field.name) && compatibleCustomField(field.type, candidate.schema)).length !== 1).map(ref),
  trelloFields: board.map(field => ({...ref(field), options: (field.options ?? []).map(option => ({id: option.id, name: option.value.text}))})),
  jiraFields: jira.map(field => ({...ref(field), options: (field.allowedValues ?? []).map(value => ({id: value.id, name: optionName(value)}))}))};
}
