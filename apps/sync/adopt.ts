import type { CustomFieldMapping, SyncConfig, UserMapEntry } from './config.ts';
import { canonicalUrl, footerOptions, type Adf, type FooterOptions } from './footer.ts';
import { adoptMarked, cardFooters, foreignCardFooters, issueFooters, type FooterInfo } from './adopt-footer.ts';
export { cardFooters, issueFooters, type FooterInfo } from './adopt-footer.ts';
import { cardTitle, humanTitle, validTitle } from './title.ts';
import { bodyMarkdown, cardBody, descriptionHold, issueBody, mediaEquivalent, sameBlocks, type Body } from './fields/description.ts';
import { statusValues } from './fields/status.ts';
import { decidePeople } from './fields/people.ts';
import { labelMap, labelValues, ruleLabel, sameSet } from './fields/labels.ts';
import { cardDate } from './fields/due.ts';
import { customValues, proposeFields } from './fields/custom-fields.ts';
import { nameKey, proposeUsers } from './users.ts';
import type { AdoptCard, AdoptIssue, AdoptionInput, RequestSummary } from './adopt-read.ts';

// ---------------------------------------------------------------------------------------------
// Footers. Unito writes the engine's wording without the ownership fragment. Some card footers carry
// a link title (`"‌"`) or a leading space, which the engine's own parser does not read; this parser does.
// ---------------------------------------------------------------------------------------------
/** Used by the reader to find links that point outside the flow. */
export const footerLinks = {card: cardFooters, issue: issueFooters};
/** The footer options of a read: its Jira site and the configured ownership markers. */
export const inputFooter = (input: Pick<AdoptionInput, 'site' | 'footer'>): FooterOptions => footerOptions({jira: {site: input.site}, footer: input.footer});

/** The human body after the adoption replaced a trailing Unito footer with the engine's footer. */
export function adoptedCardBody(desc: string, opts: FooterOptions = {}): Body {
  const footer = cardFooters(desc, opts).at(-1);
  if (!footer || footer.owned || !footer.last) return cardBody(desc, opts);
  // Marked as the engine's own footer, the engine's body rule removes it together with its divider.
  return cardBody(desc.slice(0, footer.index) + adoptMarked(footer.url, opts) + desc.slice(footer.index + footer.length), opts);
}
export function adoptedIssueBody(description: Adf | null, opts: FooterOptions = {}): Body {
  const footer = issueFooters(description, opts).at(-1);
  if (!description || !footer || footer.owned || !footer.last) return issueBody(description, opts);
  const content = description.content.slice(0, description.content.at(-2)?.type === 'rule' ? -2 : -1);
  return issueBody({...description, content}, opts);
}

// ---------------------------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------------------------
/** repairable: not cleanly linked, but one pair by rule (the evidence is stated per pair); adopt-apply adopts it. */
export type RecordClass = 'mutual' | 'repairable' | 'oneSided' | 'ambiguous' | 'outside' | 'noLink' | 'security';
export interface ClassifiedRecord {
  provider: 'trello' | 'jira'; id: string; ref: string; title: string; url: string; archived?: boolean;
  class: RecordClass; detail: string; links: string[];
  /** Card titles only: the key in a `KEY ⁃ ` prefix, and whether it names the linked record. */
  titleKey?: string; titlePrefix?: 'agrees' | 'other key' | 'none';
  /** Paired records (mutual or repairable): the counterpart's key or short link. */
  pairWith?: string;
}
export interface MutualPair {
  card: AdoptCard; issue: AdoptIssue; kind: 'mutual' | 'repairable'; evidence?: string;
  /** Rule (c) only: the key the card's legacy footer still names, proven stale on this read. */
  staleFooter?: string;
}

export const cardUrl = (card: Pick<AdoptCard, 'shortLink'>) => `https://trello.com/c/${card.shortLink}`;
export const issueUrl = (site: string, key: string) => `${site}/browse/${key}`;
export function titleKey(name: string, separator: string): string | undefined {
  return name.match(new RegExp(`^([A-Z][A-Z0-9_]*-\\d+)${separator.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))?.[1];
}
/**
 * A card title that starts with another key of the pair's own project (`PROJ-1385 ⁃ Title` on the card of PROJ-1556,
 * left from the card it was copied from). The engine's title rule strips only the pair's own key, so it would read the
 * foreign key as human text; the adoption takes the part after it as the title.
 */
export function foreignPrefix(name: string, key: string, separator: string): {key: string; human: string} | undefined {
  const tk = titleKey(name, separator), project = (k: string) => k.slice(0, k.lastIndexOf('-'));
  if (!tk || tk === key || project(tk) !== project(key)) return undefined;
  const human = name.slice(tk.length + separator.length);
  return validTitle(human) ? {key: tk, human} : undefined;
}
/** The evidence sentences of the repair rules that adopt-apply states again from its direct read. */
export const evidenceText = {
  stale: (named: string, key: string) => `the card footer still names ${named}, a leftover from the card it was copied from; its title carries ${key} and ${key} links back to it`,
  foreign: (foreign: string, key: string) => `the card title starts with ${foreign}, the key of another issue: the part after it is taken as the title and the prefix becomes ${key}`
};

export function classify(input: AdoptionInput, opts: FooterOptions = inputFooter(input)): {cards: ClassifiedRecord[]; issues: ClassifiedRecord[]; pairs: MutualPair[]} {
  const byKey = new Map(input.issues.map(issue => [issue.key, issue]));
  const byShort = new Map(input.cards.flatMap(card => [[card.shortLink, card], [card.id, card]] as [string, AdoptCard][]));
  // A moved issue keeps answering under its old key; a resolved key in this project is the same record.
  const issueFor = (key: string) => byKey.get(key) ?? (input.resolved.jira[key]?.projectId === input.project.id ? byKey.get(input.resolved.jira[key]!.key) : undefined);
  const cardFor = (short: string) => byShort.get(short) ?? (input.resolved.trello[short]?.idBoard === input.board.id ? byShort.get(input.resolved.trello[short]!.shortLink) : undefined);
  const footersOf = new Map(input.cards.map(card => [card.id, cardFooters(card.desc, opts)]));
  const cardTargets = new Map(input.cards.map(card => [card.id, [...new Set(footersOf.get(card.id)!.map(f => f.target))]]));
  const issueTargets = new Map(input.issues.map(issue => [issue.id, [...new Set(issueFooters(issue.description, opts).map(f => f.target))]]));
  const claimsOnIssue = new Map<string, string[]>(), claimsOnCard = new Map<string, string[]>();
  for (const card of input.cards) for (const target of cardTargets.get(card.id)!) { const issue = issueFor(target); if (issue) claimsOnIssue.set(issue.id, [...claimsOnIssue.get(issue.id) ?? [], card.id]); }
  for (const issue of input.issues) for (const target of issueTargets.get(issue.id)!) { const card = cardFor(target); if (card) claimsOnCard.set(card.id, [...claimsOnCard.get(card.id) ?? [], issue.id]); }
  const sep = input.titleSeparator;
  const pairs: MutualPair[] = [];
  const keyOfIssue = new Map(input.issues.map(issue => [issue.id, issue.key]));
  const shortOfCard = new Map(input.cards.map(card => [card.id, card.shortLink]));
  const titled = new Map<string, string[]>();
  for (const card of input.cards) { const tk = titleKey(card.name, sep); if (tk) titled.set(tk, [...titled.get(tk) ?? [], card.id]); }
  const notLast = (card: AdoptCard, issue: AdoptIssue) => [!footersOf.get(card.id)!.at(-1)!.last && 'the card footer', !issueFooters(issue.description, opts).at(-1)!.last && 'the issue footer'].filter(Boolean);

  // The issue's own link decides. When issue X's footer names exactly one card T, T's footer names only X and no other
  // issue names T, the two name each other, whatever other cards name X in their footers or carry its key in their
  // titles. Those links are claims from one side only: they make neither T nor X ambiguous, and their cards are
  // classified on their own (rule (c), or unadopted).
  // One exception: T is archived and an open card names X too (and is not proven to belong elsewhere). The work may
  // have moved to the open card, and adopting (T, X) would take X away from it: that shape stays ambiguous.
  const closedCard = new Map(input.cards.map(card => [card.id, card.closed]));
  const linked = new Map<string, AdoptCard>(), linkedIssue = new Map<string, string>();
  for (const issue of input.issues) {
    const targets = issueTargets.get(issue.id)!, card = targets.length === 1 ? cardFor(targets[0]) : undefined;
    if (!card) continue;
    const back = cardTargets.get(card.id)!;
    if (back.length !== 1 || issueFor(back[0])?.id !== issue.id || (claimsOnCard.get(card.id) ?? []).length !== 1) continue;
    linked.set(issue.id, card); linkedIssue.set(card.id, issue.id);
  }
  /** The card whose mutual link with this issue stands against every other claim; read again as stale claims fall away. */
  const core = (issueId: string): AdoptCard | undefined => {
    const card = linked.get(issueId);
    return card && !(card.closed && (claimsOnIssue.get(issueId) ?? []).some(id => id !== card.id && !closedCard.get(id))) ? card : undefined;
  };

  // Rule (c): a card whose one legacy footer names issue X, while its title carries the key of issue K, K's footer names
  // this card, and nobody else claims either. The footer is a leftover of the card it was copied from: the card pairs
  // with K, and its link no longer counts as a claim on X. A claim proven stale may free the K of another card (a copy
  // of a copy), so the proof runs until nothing new is found; it only ever removes claims of cards paired elsewhere,
  // so each pass can only add proofs and the result does not depend on the order of the cards.
  // For a card that looks like this (its footer names one issue, its title another) the answer is the proof, or the
  // part of it that is missing, in words for the report; undefined for any other card.
  const stale = new Map<string, {issue: AdoptIssue; named: string}>();
  const staleProof = (card: AdoptCard): {issue: AdoptIssue; named: string} | string | undefined => {
    if (foreignCardFooters(card.desc, opts).length) return undefined;
    const footers = footersOf.get(card.id)!, tk = titleKey(card.name, sep);
    if (footers.length !== 1 || !tk || tk === footers[0].target) return undefined;
    const issue = byKey.get(tk), named = issueFor(footers[0].target);
    if (issue && named?.id === issue.id) return undefined;
    if (!issue) return `${tk} is not an issue of this project`;
    if (footers[0].owned) return `the footer naming ${footers[0].target} is the engine's own, not a leftover`;
    if (issue.security) return `${tk} has a security level`;
    // X must be an issue of this project that was read and that belongs to another card of the board: an X that names
    // nobody may be this card's real issue (the card was pointed to X and its title never followed).
    if (!named) return `${footers[0].target} is outside the project or cannot be read, so what it links is unknown`;
    const owner = issueTargets.get(named.id)!, ownerCard = owner.length === 1 ? cardFor(owner[0]) : undefined;
    if (!owner.length) return `${footers[0].target}, which the footer names, links no card, so this card may belong to it`;
    if (owner.length > 1) return `${footers[0].target}, which the footer names, links several cards`;
    if (!ownerCard) return `${footers[0].target}, which the footer names, links a card outside the board, so this card may belong to it`;
    const back = issueTargets.get(issue.id)!, linked = back.length === 1 ? cardFor(back[0]) : undefined;
    if (!back.length) return `${tk} has no footer link`;
    if (back.length > 1) return `${tk} links several cards`;
    if (linked?.id !== card.id) return `${tk} does not link back to this card (it links ${linked ? `card ${linked.shortLink}` : 'a card outside the board'})`;
    const alsoLinking = (claimsOnCard.get(card.id) ?? []).filter(id => id !== issue.id);
    if (alsoLinking.length) return `this card is also linked by ${alsoLinking.map(id => keyOfIssue.get(id)).join(', ')}`;
    const rivals = claimsOnIssue.get(issue.id) ?? [];
    if (rivals.length) return `${tk} is also named by the footer of ${rivals.map(id => shortOfCard.get(id)).join(', ')}`;
    // A title claim does not count from a card that is proven to belong to another issue (the two name each other).
    const sameTitle = titled.get(tk)!.filter(id => id !== card.id && !(linkedIssue.has(id) && core(linkedIssue.get(id)!)));
    if (sameTitle.length) return `${tk} is also named by the title of ${sameTitle.map(id => shortOfCard.get(id)).join(', ')}`;
    return {issue, named: footers[0].target};
  };
  for (let found = true; found; ) {
    found = false;
    for (const card of input.cards) {
      const proof = stale.has(card.id) ? undefined : staleProof(card);
      if (!proof || typeof proof === 'string') continue;
      stale.set(card.id, proof); found = true;
      const named = issueFor(proof.named)!;
      claimsOnIssue.set(named.id, claimsOnIssue.get(named.id)!.filter(id => id !== card.id));
    }
  }

  const classifyCard = (card: AdoptCard): ClassifiedRecord => {
    const targets = cardTargets.get(card.id)!, tk = titleKey(card.name, sep);
    const foreign = foreignCardFooters(card.desc, opts);
    const base = {provider: 'trello' as const, id: card.id, ref: card.shortLink, title: card.name, url: cardUrl(card), archived: card.closed, links: targets, ...(tk ? {titleKey: tk} : {})};
    const prefix = (key: string) => ({titlePrefix: !tk ? 'none' as const : tk === key ? 'agrees' as const : 'other key' as const});
    if (foreign.length) return {...base, class: 'outside', detail: `links ${foreign.join(', ')} on another Jira site`};
    const proof = stale.get(card.id);
    if (proof) {
      const moved = notLast(card, proof.issue);
      const evidence = evidenceText.stale(proof.named, proof.issue.key) + (moved.length ? `; ${moved.join(' and ')} ${moved.length > 1 ? 'are' : 'is'} not the last block` : '');
      pairs.push({card, issue: proof.issue, kind: 'repairable', evidence, staleFooter: proof.named});
      return {...base, titlePrefix: 'agrees', class: 'repairable', detail: evidence, pairWith: proof.issue.key};
    }
    if (!targets.length && (claimsOnCard.get(card.id) ?? []).length > 1) return {...base, class: 'ambiguous', detail: `no footer, but linked by several issues: ${claimsOnCard.get(card.id)!.map(id => keyOfIssue.get(id)).join(', ')}`};
    if (!targets.length) {
      // Rule (a): only the issue links; the card has no footer and its title carries that issue's key; nobody else claims either.
      const issue = tk ? byKey.get(tk) : undefined;
      const back = issue ? issueTargets.get(issue.id)!.map(cardFor) : [];
      if (issue && !issue.security && back.length === 1 && back[0]?.id === card.id && !(claimsOnIssue.get(issue.id) ?? []).length
        && (claimsOnCard.get(card.id) ?? []).length === 1 && titled.get(tk!)!.length === 1) {
        const evidence = `only the issue links: the card has no footer, its title carries ${issue.key}, and no other record claims either`;
        pairs.push({card, issue, kind: 'repairable', evidence});
        return {...base, titlePrefix: 'agrees', class: 'repairable', detail: evidence, pairWith: issue.key};
      }
      return {...base, class: 'noLink', detail: tk ? `no footer link; the title names ${tk}` : 'no footer link'};
    }
    if (targets.length > 1) return {...base, class: 'ambiguous', detail: `links several issues: ${targets.join(', ')}`};
    const claimants = claimsOnCard.get(card.id) ?? [];
    if (claimants.length > 1) return {...base, class: 'ambiguous', detail: `linked by several issues: ${claimants.map(id => keyOfIssue.get(id)).join(', ')}`};
    const issue = issueFor(targets[0]);
    if (!issue) {
      const resolved = input.resolved.jira[targets[0]];
      return {...base, ...prefix(targets[0]), class: 'outside', detail: resolved ? `links ${targets[0]}, an issue of another project` : `links ${targets[0]}, which cannot be read (deleted, moved or no access)`};
    }
    // The issue and another card name each other: this card's link is a claim from one side only.
    const mate = core(issue.id);
    if (mate && mate.id !== card.id) {
      // An issue that names this card is said by name: "never got its own issue" would invite a duplicate.
      const namedBy = claimants.map(id => keyOfIssue.get(id)!);
      const detail = tk !== issue.key ? `only the card links: ${issue.key} and card ${mate.shortLink} link each other${namedBy.length && namedBy[0] !== tk ? `; ${namedBy[0]} links this card` : ''}`
        : namedBy.length ? `footer and title still name ${issue.key}, which links back to ${mate.shortLink}; ${namedBy[0]} links this card`
        : `a copy that never got its own issue: footer and title still name ${issue.key}, which links back to ${mate.shortLink}`;
      return {...base, ...prefix(issue.key), class: 'oneSided', detail};
    }
    const others = mate ? [] : (claimsOnIssue.get(issue.id) ?? []).filter(id => id !== card.id);
    if (others.length) {
      const named = linked.get(issue.id);
      const archived = named ? `; ${issue.key} links back to ${named.id === card.id ? 'this card' : `card ${named.shortLink}`}, which is archived, while an open card links it too` : '';
      return {...base, ...prefix(issue.key), class: 'ambiguous', detail: `${issue.key} is also linked by ${others.map(id => shortOfCard.get(id)).join(', ')}${archived}`};
    }
    if (issue.security) return {...base, ...prefix(issue.key), class: 'security', detail: `links ${issue.key}, which has a security level (skipped by rule 8)`};
    const back = issueTargets.get(issue.id)!.map(cardFor);
    if (back.length === 1 && back[0]?.id === card.id && (claimsOnCard.get(card.id) ?? []).length === 1) {
      // Rule (b): both link each other, but a footer is not the last block of its description.
      // Rule (d): both link each other, but the card title starts with another key of the project.
      const moved = notLast(card, issue), foreign = foreignPrefix(card.name, issue.key, sep);
      if (moved.length || foreign) {
        const evidence = 'both link each other, but ' + [moved.length && `${moved.join(' and ')} ${moved.length > 1 ? 'are' : 'is'} not the last block`, foreign && evidenceText.foreign(foreign.key, issue.key)].filter(Boolean).join('; ');
        pairs.push({card, issue, kind: 'repairable', evidence});
        return {...base, ...prefix(issue.key), class: 'repairable', detail: evidence, pairWith: issue.key};
      }
      pairs.push({card, issue, kind: 'mutual'});
      return {...base, ...prefix(issue.key), class: 'mutual', detail: `paired with ${issue.key}`, pairWith: issue.key};
    }
    const why = !back.length ? `${issue.key} has no footer link` : back.some(other => other && other.id !== card.id) ? `${issue.key} links another card` : `${issue.key} links a card outside the board`;
    return {...base, ...prefix(issue.key), class: 'oneSided', detail: `only the card links: ${why}`};
  };
  const cards = input.cards.map((card): ClassifiedRecord => {
    const record = classifyCard(card), missing = record.pairWith ? undefined : staleProof(card);
    // A card whose footer names one issue and whose title names another, and that is not paired: say what is missing.
    return typeof missing === 'string' ? {...record, detail: `${record.detail}; not paired with ${titleKey(card.name, sep)}, which the title names: ${missing}`} : record;
  });
  const paired = new Map(pairs.map(pair => [pair.issue.id, pair]));
  const issues = input.issues.map((issue): ClassifiedRecord => {
    const targets = issueTargets.get(issue.id)!;
    const base = {provider: 'jira' as const, id: issue.id, ref: issue.key, title: issue.summary, url: issueUrl(input.site, issue.key), links: targets};
    if (issue.security) return {...base, class: 'security', detail: 'security level present: skipped by rule 8'};
    const pair = paired.get(issue.id);
    if (pair) return {...base, class: pair.kind, detail: pair.evidence ?? `paired with ${pair.card.shortLink}`, pairWith: pair.card.shortLink};
    const claimants = claimsOnIssue.get(issue.id) ?? [];
    if (claimants.length > 1) return {...base, class: 'ambiguous', detail: `linked by several cards: ${claimants.map(id => shortOfCard.get(id)).join(', ')}`};
    if (!targets.length) return {...base, class: 'noLink', detail: claimants.length ? `no footer link, but card ${shortOfCard.get(claimants[0])} links it` : 'no footer link'};
    if (targets.length > 1) return {...base, class: 'ambiguous', detail: `links several cards: ${targets.join(', ')}`};
    const card = cardFor(targets[0]);
    if (!card) {
      const resolved = input.resolved.trello[targets[0]];
      return {...base, class: 'outside', detail: resolved ? `links card ${targets[0]} on another board` : `links card ${targets[0]}, which cannot be read (deleted or no access)`};
    }
    const others = (claimsOnCard.get(card.id) ?? []).filter(id => id !== issue.id);
    if (others.length) return {...base, class: 'ambiguous', detail: `card ${card.shortLink} is also linked by ${others.map(id => keyOfIssue.get(id)).join(', ')}`};
    const back = cardTargets.get(card.id)!;
    const why = !back.length ? `card ${card.shortLink} has no footer link` : back.length > 1 ? `card ${card.shortLink} links several issues` : `card ${card.shortLink} links ${back[0]}`;
    const tk = titleKey(card.name, sep);
    return {...base, class: 'oneSided', detail: `only the issue links: ${why}; the card title ${tk === issue.key ? 'names this issue' : tk ? `names ${tk}` : 'has no key prefix'}`};
  });
  return {cards, issues, pairs};
}

// ---------------------------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------------------------
export interface StatusProposal {
  lists: {listId: string; name: string; statusIds: string[]; defaultStatusId: string | null; basis: string}[];
  doneStatusId: string | null; statusNames: Record<string, string>;
  unassignedStatuses: string[]; cooccurrence: {list: string; status: string; pairs: number}[];
}
// Common names of the same step, for lists that no paired issue sits in yet (boards commonly group them the same way).
const statusSynonyms: Record<string, string[]> = {
  'to do': ['to do', 'zu erledigen', 'selected for development', 'open', 'offen'], doing: ['doing', 'in progress', 'in arbeit'],
  'in review': ['in review', 'review'], done: ['done', 'erledigt', 'fertig'], backlog: ['backlog'], blocked: ['blocked', 'blockiert']
};
const plainName = (name: string) => name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Each open list gets every status its paired issues use, most used first; lists without data are matched by name. */
export function proposeStatus(input: AdoptionInput, pairs: MutualPair[]): StatusProposal {
  const open = input.lists.filter(list => !list.closed).sort((a, b) => a.pos - b.pos);
  const counts = new Map<string, Map<string, number>>();
  for (const {card, issue} of pairs) {
    const row = counts.get(card.idList) ?? new Map<string, number>();
    row.set(issue.status.id, (row.get(issue.status.id) ?? 0) + 1);
    counts.set(card.idList, row);
  }
  const statusNames = Object.fromEntries(input.statuses.map(s => [s.id, s.name]));
  const known = new Set(input.statuses.map(s => s.id));
  const lists = open.map(list => {
    const used = [...counts.get(list.id) ?? []].filter(([id]) => known.has(id)).sort((a, b) => b[1] - a[1]);
    return {listId: list.id, name: list.name, statusIds: used.map(([id]) => id), defaultStatusId: used[0]?.[0] ?? null as string | null,
      basis: used.length ? 'paired issues of cards in this list: ' + used.map(([id, n]) => `${statusNames[id]} ${n}`).join(', ') : '', total: used.reduce((a, [, n]) => a + n, 0)};
  });
  const assigned = new Set(lists.flatMap(list => list.statusIds));
  for (const list of lists.filter(list => !list.statusIds.length)) {
    const names = statusSynonyms[plainName(list.name)] ?? [plainName(list.name)];
    const matches = input.statuses.filter(s => !assigned.has(s.id) && names.includes(plainName(s.name)))
      .sort((a, b) => names.indexOf(plainName(a.name)) - names.indexOf(plainName(b.name)));
    list.statusIds = matches.map(s => s.id);
    list.defaultStatusId = matches[0]?.id ?? null;
    list.basis = matches.length ? 'no paired issue in this list; matched by name' : 'no status found for this list';
    for (const s of matches) assigned.add(s.id);
  }
  // A Jira change moves a card to the first list holding the status: the list with most pairs comes first.
  lists.sort((a, b) => b.total - a.total);
  const usage = (id: string) => pairs.filter(pair => pair.issue.status.id === id).length;
  const doneStatusId = input.statuses.filter(s => s.category === 'done' && assigned.has(s.id)).sort((a, b) => usage(b.id) - usage(a.id))[0]?.id ?? null;
  const listName = new Map(input.lists.map(list => [list.id, list.name + (list.closed ? ' (archived list)' : '')]));
  const cooccurrence = [...counts].flatMap(([list, row]) => [...row].map(([status, n]) => ({list: listName.get(list) ?? list, status: statusNames[status] ?? status, pairs: n})))
    .sort((a, b) => a.list.localeCompare(b.list) || b.pairs - a.pairs);
  return {lists: lists.map(({total: _total, ...list}) => list), doneStatusId, statusNames, unassignedStatuses: input.statuses.filter(s => !assigned.has(s.id)).map(s => s.name), cooccurrence};
}

export interface FieldProposal {
  trello: {id: string; name: string; type: string; options: string[]; cardsWithValue: number};
  jira: {id: string; name: string} | null; proposed: boolean; note: string;
}
export function proposeCustomFields(input: AdoptionInput): {fields: FieldProposal[]; mappings: CustomFieldMapping[]; footerFields: {trelloFieldId: string; name: string}[]} {
  const proposal = proposeFields(input.customFields, input.jiraFields);
  // Rows of the Unito issue footer ("Task owner: A. Example") show a board field by name.
  const footerNames = new Set(input.issues.flatMap(issue => {
    const last = issue.description?.content.at(-1);
    return issueFooters(issue.description, inputFooter(input)).at(-1)?.last ? (last?.content ?? []).filter(node => node.type === 'text' && /^[^:\n]+: /.test(node.text ?? '')).map(node => node.text!.split(':')[0].trim()) : [];
  }));
  const mappings: CustomFieldMapping[] = [];
  const fields = input.customFields.map((field): FieldProposal => {
    const match = proposal.mappings.find(m => m.trello.id === field.id);
    const jira = match ? input.jiraFields.find(f => f.id === match.jira.id)! : undefined;
    const used = input.cards.filter(card => card.customFieldItems.some(item => item.idCustomField === field.id && (item.idValue || item.value && Object.keys(item.value).length))).length;
    const inFooter = footerNames.has(field.name);
    if (jira && field.type !== 'checkbox' && used) mappings.push({trelloFieldId: field.id, jiraFieldId: jira.id, trelloType: field.type, jiraSchema: jira.schema, direction: 'both', ...(jira.id === 'priority' ? {jiraClearable: false} : {})});
    const sameName = input.jiraFields.filter(f => nameKey(f.name) === nameKey(field.name));
    const note = jira ? field.type === 'checkbox' ? 'candidate needs an explicit value map' : used ? 'candidate: same name and a compatible type' : 'same name and a compatible type, but no card uses this field: not proposed'
      : sameName.length ? `a Jira field "${sameName[0].name}" exists, but its type does not fit a ${field.type} field`
      : inFooter ? 'no Jira field; Unito shows it today as a row of the issue footer (candidate footer field)' : 'no Jira field with this name';
    return {trello: {id: field.id, name: field.name, type: field.type, options: (field.options ?? []).map(o => o.value.text), cardsWithValue: used}, jira: jira ? {id: jira.id, name: jira.name} : null, proposed: mappings.some(m => m.trelloFieldId === field.id), note};
  });
  const footerFields = input.customFields.filter(field => footerNames.has(field.name) && !mappings.some(m => m.trelloFieldId === field.id)).map(field => ({trelloFieldId: field.id, name: field.name}));
  return {fields, mappings, footerFields};
}

export interface LabelProposal { board: {id: string; name: string; color: string | null; cards: number; jiraName: string; onIssues: number}[]; jiraOnly: {name: string; issues: number}[] }
export function proposeLabels(input: AdoptionInput): LabelProposal {
  const issueCount = (name: string) => input.issues.filter(issue => issue.labels.includes(name)).length;
  const board = input.boardLabels.map(label => ({id: label.id, name: label.name, color: label.color, cards: input.cards.filter(card => card.labels.some(l => l.id === label.id)).length, jiraName: label.name ? ruleLabel(label.name) : '', onIssues: label.name ? issueCount(ruleLabel(label.name)) : 0}));
  const names = new Set(board.map(label => label.jiraName));
  const jiraOnly = [...new Set(input.issues.flatMap(issue => issue.labels))].filter(name => !names.has(name)).sort().map(name => ({name, issues: issueCount(name)}));
  return {board, jiraOnly};
}

// ---------------------------------------------------------------------------------------------
// Field comparison at the first cycle
// ---------------------------------------------------------------------------------------------
export type Rule = 'trelloLeads' | 'lastChanged';
export interface FieldResult { field: string; state: 'equal' | 'different' | 'unmapped' | 'unreadable'; trello?: string; jira?: string; newer?: 'trello' | 'jira'; note?: string }
export interface Outcome { toJira: number; toTrello: number; held: number; kept: number }
export interface FieldTotals { field: string; equal: number; different: number; unmapped: number; unreadable: number; trelloLeads: Outcome; lastChanged: Outcome }
export interface PairResult { card: string; issue: string; cardUrl: string; issueUrl: string; title: string; newer: 'trello' | 'jira'; fields: FieldResult[]; prefixRestore: boolean }

const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** Short, single-line and safe for the report: no e-mail address and no em dash. */
export function short(value: string, max = 80): string {
  const text = value.replace(email, '[e-mail]').replace(/\u2014/g, '–').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text || '(empty)';
}
function firstDifference(a: string, b: string): {trello: string; jira: string} {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const start = Math.max(0, i - 20), cut = (s: string) => (start ? '…' : '') + s.slice(start);
  return {trello: short(cut(a), 70), jira: short(cut(b), 70)};
}

/** A configuration built from the proposals, used only to run the engine's comparison functions. */
export function planConfig(input: AdoptionInput, status: StatusProposal, users: UserMapEntry[], mappings: CustomFieldMapping[]): SyncConfig {
  return {
    flow: 'adopt', titleSeparator: input.titleSeparator, due: {timeZone: input.timeZone},
    trello: {lists: input.lists.map(({id, name, closed}) => ({id, name, closed}))},
    status: {resolvedAt: input.readAt, doneStatusId: status.doneStatusId ?? '', statusNames: status.statusNames,
      lists: status.lists.filter(list => list.defaultStatusId).map(list => ({listId: list.listId, name: list.name, statusIds: list.statusIds, defaultStatusId: list.defaultStatusId!}))},
    users: users.map(user => ({...user, confirmed: true})), labels: {map: [], createMissingBoardLabels: false}, customFields: mappings
  } as unknown as SyncConfig;
}

export function comparePair(input: AdoptionInput, config: SyncConfig, pair: MutualPair): PairResult {
  const {card, issue} = pair, sep = input.titleSeparator, results: FieldResult[] = [];
  const newer: 'trello' | 'jira' = Date.parse(card.dateLastActivity) >= Date.parse(issue.updated) ? 'trello' : 'jira';
  const push = (field: string, state: FieldResult['state'], trello?: string, jira?: string, note?: string) =>
    results.push({field, state, ...(trello !== undefined ? {trello} : {}), ...(jira !== undefined ? {jira} : {}), ...(state === 'different' ? {newer} : {}), ...(note ? {note} : {})});

  // A foreign key in front of the title is not human text: the part after it is compared (rule (d)).
  const foreign = foreignPrefix(card.name, issue.key, sep);
  const ct = foreign?.human ?? humanTitle(card.name, issue.key, sep), jt = issue.summary;
  // The engine reads the whole card title, foreign key included: longer than 255 characters, it would hold the title.
  const tooLong = !!foreign && !validTitle(card.name);
  if (tooLong) push('title', 'unreadable', short(ct), short(jt), foreignTitleLong(foreign!.key));
  else if (!validTitle(ct) || !validTitle(jt)) push('title', 'unreadable', short(ct), short(jt), 'empty, multiline or longer than 255 characters');
  else push('title', ct === jt ? 'equal' : 'different', short(ct), short(jt), foreign && ct !== jt ? foreignTitleHold(foreign.key, !!titleKey(jt, sep)) : undefined);

  try {
    const fo = inputFooter(input), t = adoptedCardBody(card.desc, fo), j = adoptedIssueBody(issue.description, fo);
    if (sameBlocks(t.blocks, j.blocks) || mediaEquivalent(t, j)) push('description', 'equal');
    else {
      const diff = firstDifference(bodyMarkdown(t.blocks), bodyMarkdown(j.blocks));
      const holds = (['jira', 'trello'] as const).map(target => descriptionHold({kind: 'write', target, value: target === 'jira' ? t.blocks : j.blocks}, t, j));
      push('description', 'different', diff.trello, diff.jira, [holds[0] && 'a write to Jira would be held (Jira content the converter cannot carry)', holds[1] && 'a write to Trello would be held (Trello content the converter cannot carry)'].filter(Boolean).join('; ') || undefined);
    }
  } catch { push('description', 'unreadable', undefined, undefined, 'description cannot be read by the converter'); }

  const values = statusValues(config, card, {fields: {status: issue.status}});
  const listName = input.lists.find(list => list.id === card.idList)?.name ?? card.idList;
  if (!values.trello || !values.jira) push('status', 'unmapped', listName, issue.status.name, !values.trello ? 'list has no status in the proposal' : 'status has no list in the proposal');
  else push('status', values.trello === values.jira ? 'equal' : 'different', listName, issue.status.name);

  const users = config.users ?? [], byMember = new Map(users.map(u => [u.trelloMemberId, u])), byAccount = new Map(users.map(u => [u.jiraAccountId, u]));
  const mapped = card.idMembers.filter(id => byMember.has(id)), assignee = issue.assignee;
  const memberNames = mapped.map(id => byMember.get(id)!.displayName).join(', ') || '(none)';
  if (assignee && !byAccount.has(assignee.accountId)) push('people', 'unmapped', memberNames, assignee.displayName, 'assignee is not in the user map');
  else {
    const equal = assignee ? mapped.includes(byAccount.get(assignee.accountId)!.trelloMemberId) : !mapped.length;
    const action = decidePeople(users, card.idMembers, assignee?.accountId ?? null);
    const engine = action.kind === 'add-member' ? `engine rule: add ${byMember.get(action.memberId)?.displayName} to the card` : action.kind === 'assign' ? `engine rule: assign ${action.accountId ? byAccount.get(action.accountId)?.displayName : 'nobody'} in Jira` : 'engine rule: no write';
    push('people', equal ? 'equal' : 'different', memberNames, assignee?.displayName ?? '(unassigned)', equal ? undefined : engine);
  }

  const labels = labelValues(labelMap(config, input.boardLabels.map(l => ({...l}))), card, {fields: {labels: issue.labels}});
  push('labels', sameSet(labels.trello, labels.jira) ? 'equal' : 'different', labels.trello.join(', ') || '(none)', labels.jira.join(', ') || '(none)', labels.unmapped.length ? `not mapped: ${labels.unmapped.join(', ')}` : undefined);

  const td = cardDate(config, card), jd = issue.duedate;
  push('due', td === jd ? 'equal' : 'different', td ?? '(none)', jd ?? '(none)');

  for (const mapping of config.customFields ?? []) {
    const board = input.customFields.find(f => f.id === mapping.trelloFieldId)!, jira = input.jiraFields.find(f => f.id === mapping.jiraFieldId)!;
    const fields = mapping.jiraFieldId === 'priority' ? {...issue.fields, priority: issue.priority} : issue.fields;
    const v = customValues(mapping, board, jira, card, {fields} as never, config.due);
    const name = `${board.name} → ${jira.name}`;
    const show = (value: unknown, side: 'trello' | 'jira') => value === null ? '(empty)' : value === undefined
      ? side === 'trello' ? short(board.options?.find(o => o.id === card.customFieldItems.find(i => i.idCustomField === board.id)?.idValue)?.value.text ?? 'unsupported value') : short(JSON.stringify((fields as Record<string, {name?: string; value?: string}>)[mapping.jiraFieldId]?.name ?? (fields as Record<string, {value?: string}>)[mapping.jiraFieldId]?.value ?? 'unsupported value'))
      : side === 'trello' && mapping.trelloType === 'list' ? short(board.options?.find(o => o.id === value)?.value.text ?? String(value)) : short(String(value));
    if (v.trello === undefined || v.jira === undefined) push(name, 'unmapped', show(v.trello, 'trello'), show(v.jira, 'jira'), 'a value has no counterpart option');
    else push(name, JSON.stringify(v.trello) === JSON.stringify(v.jira) ? 'equal' : 'different', show(v.trello, 'trello'), show(v.jira, 'jira'),
      mapping.jiraClearable === false && v.trello === null && v.jira !== null ? 'Jira value cannot be cleared: Trello leads keeps the Jira value' : undefined);
  }
  return {card: card.shortLink, issue: issue.key, cardUrl: cardUrl(card), issueUrl: issueUrl(input.site, issue.key), title: short(ct, 120), newer, fields: results,
    // With a foreign key the prefix is written only when the titles are equal after it; every other case is a title write or a hold.
    prefixRestore: foreign ? !tooLong && ct === jt : card.name !== cardTitle(ct, issue.key, sep)};
}

/**
 * A differing title under a foreign key: the engine can only send the whole card title to Jira, key included, so
 * adopt-apply holds the pair when the card's title wins. A winning Jira summary reaches the card with the right key,
 * unless it starts with a key itself (`both`): then the card would get a doubled prefix, and that write is held too.
 */
export const foreignTitleHold = (foreign: string, both: boolean) => `the title starts with ${foreign}, another issue's key: a write to Jira would be held${both ? ', a write to Trello would be held' : ' until it is removed'}`;

export const foreignTitleLong = (foreign: string) => `with ${foreign}, another issue's key, in front, the card title is longer than 255 characters: held at adoption`;

/** What each candidate rule would write for one field difference. Held and kept fields are not written. */
export function outcome(result: FieldResult, rule: Rule): 'toJira' | 'toTrello' | 'held' | 'kept' {
  const target = rule === 'trelloLeads' || result.newer === 'trello' ? 'jira' : 'trello';
  if ((result.field === 'description' || result.field === 'title') && result.note?.includes(`write to ${target === 'jira' ? 'Jira' : 'Trello'} would be held`)) return 'held';
  // The engine never removes a card member: a newer Jira side without an assignee cannot reach the card.
  if (result.field === 'people' && target === 'trello' && result.jira === '(unassigned)') return 'kept';
  if (target === 'jira' && result.note?.startsWith('Jira value cannot be cleared')) return 'kept';
  return target === 'jira' ? 'toJira' : 'toTrello';
}

export function totals(results: PairResult[]): FieldTotals[] {
  const map = new Map<string, FieldTotals>();
  const empty = (): Outcome => ({toJira: 0, toTrello: 0, held: 0, kept: 0});
  for (const pair of results) for (const field of pair.fields) {
    const row = map.get(field.field) ?? {field: field.field, equal: 0, different: 0, unmapped: 0, unreadable: 0, trelloLeads: empty(), lastChanged: empty()};
    row[field.state]++;
    if (field.state === 'different') for (const rule of ['trelloLeads', 'lastChanged'] as const) row[rule][outcome(field, rule)]++;
    map.set(field.field, row);
  }
  return [...map.values()];
}

// ---------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------
export interface AdoptionPlan {
  generatedAt: string; readAt: string;
  board: {name: string; url: string; id: string}; project: {key: string; name: string; id: string; url: string};
  requests: RequestSummary[];
  counts: {
    cards: number; archivedCards: number; issues: number; mutualPairs: number; repairablePairs: number; openPairs: number; archivedPairs: number;
    cardClasses: Record<RecordClass, number>; issueClasses: Record<RecordClass, number>;
  };
  /** Pairs adopt-apply adopts by rule although they are not cleanly linked, with the evidence per pair. */
  repairable: {card: string; issue: string; cardUrl: string; issueUrl: string; archived: boolean; evidence: string}[];
  /** Label additions and removals per side under each rule, from the actual label sets of the open pairs. */
  labelChanges: {trelloLeads: LabelChange; lastChanged: LabelChange};
  archive: {pairsWithArchivedCard: number; issueNotDone: {card: string; issue: string; cardUrl: string; issueUrl: string; status: string}[]};
  fields: FieldTotals[];
  prefixRestore: number;
  footers: {
    cardsToReplace: number; issuesToReplace: number;
    cardsWithFooter: number; issuesWithFooter: number;
    cardsNotLast: ClassifiedRecord[]; issuesNotLast: ClassifiedRecord[];
    cardsEngineUnreadable: number; issueFooterRows: number; issueFooterRowExample: string | null;
    /** Open pairs: cards without footer that get the engine footer; footers not last that are removed where they stand. */
    cardsToAppend: number; notLastToMove: number;
  };
  comments: {cards: number; issues: number; cardsWithComments: number; issuesWithComments: number};
  attachments: {cards: number; issues: number; cardsWithAttachments: number; issuesWithAttachments: number};
  proposals: {
    status: StatusProposal; users: ReturnType<typeof proposeUsers> & {usage: {name: string; side: 'trello' | 'jira'; records: number}[]};
    customFields: ReturnType<typeof proposeCustomFields>; labels: LabelProposal;
  };
  records: {cards: ClassifiedRecord[]; issues: ClassifiedRecord[]};
  pairs: PairResult[];
}

export interface LabelChange { issueAdd: number; issueRemove: number; cardAdd: number; cardRemove: number }
/** What each rule does to the label sets: a Trello win makes the issue's mapped labels equal the card's, and the reverse. */
export function labelChanges(sets: {trello: string[]; jira: string[]; newer: 'trello' | 'jira'}[]): {trelloLeads: LabelChange; lastChanged: LabelChange} {
  const empty = (): LabelChange => ({issueAdd: 0, issueRemove: 0, cardAdd: 0, cardRemove: 0});
  const result = {trelloLeads: empty(), lastChanged: empty()};
  for (const {trello, jira, newer} of sets) {
    const onlyCard = trello.filter(l => !jira.includes(l)).length, onlyIssue = jira.filter(l => !trello.includes(l)).length;
    for (const rule of ['trelloLeads', 'lastChanged'] as const) {
      const row = result[rule];
      if (rule === 'trelloLeads' || newer === 'trello') { row.issueAdd += onlyCard; row.issueRemove += onlyIssue; }
      else { row.cardAdd += onlyIssue; row.cardRemove += onlyCard; }
    }
  }
  return result;
}

export function buildPlan(input: AdoptionInput, requests: RequestSummary[] = [], now = new Date()): AdoptionPlan {
  const {cards, issues, pairs} = classify(input);
  const status = proposeStatus(input, pairs);
  const users = proposeUsers([...input.members, ...input.formerMembers], input.jiraUsers);
  const customFields = proposeCustomFields(input);
  const config = planConfig(input, status, users.users, customFields.mappings);
  const open = pairs.filter(pair => !pair.card.closed), archived = pairs.filter(pair => pair.card.closed);
  const results = open.map(pair => comparePair(input, config, pair));
  const count = (records: ClassifiedRecord[]) => Object.fromEntries((['mutual', 'repairable', 'oneSided', 'ambiguous', 'outside', 'noLink', 'security'] as const).map(k => [k, records.filter(r => r.class === k).length])) as Record<RecordClass, number>;
  const fo = inputFooter(input), cardFooter = new Map(input.cards.map(card => [card.id, cardFooters(card.desc, fo)]));
  const issueFooter = new Map(input.issues.map(issue => [issue.id, issueFooters(issue.description, fo)]));
  const notOwnedLast = (f: FooterInfo[]) => !!f.length && !f.at(-1)!.owned && f.at(-1)!.last;
  const usage: {name: string; side: 'trello' | 'jira'; records: number}[] = [
    ...[...input.members, ...input.formerMembers].map(m => ({name: m.fullName, side: 'trello' as const, records: input.cards.filter(c => c.idMembers.includes(m.id)).length})),
    ...[...new Map(input.issues.filter(i => i.assignee).map(i => [i.assignee!.accountId, i.assignee!.displayName]))].map(([id, name]) => ({name, side: 'jira' as const, records: input.issues.filter(i => i.assignee?.accountId === id).length}))
  ].filter(u => u.records).sort((a, b) => b.records - a.records);
  const done = status.doneStatusId;
  const map = labelMap(config, input.boardLabels.map(l => ({...l})));
  const labelSets = open.map(({card, issue}) => ({...labelValues(map, card, {fields: {labels: issue.labels}}), newer: Date.parse(card.dateLastActivity) >= Date.parse(issue.updated) ? 'trello' as const : 'jira' as const}));
  const rowExample = input.issues.flatMap(i => issueFooter.get(i.id)!.at(-1)?.last ? (i.description?.content.at(-1)?.content ?? []).filter(n => n.type === 'text' && /^[^:\n]+: /.test(n.text ?? '')).map(n => n.text!) : [])[0] ?? null;
  return {
    generatedAt: now.toISOString(), readAt: input.readAt,
    board: {name: input.board.name, url: `https://trello.com/b/${input.board.shortLink}`, id: input.board.id},
    project: {key: input.project.key, name: input.project.name, id: input.project.id, url: `${input.site}/browse/${input.project.key}`},
    requests,
    counts: {cards: input.cards.length, archivedCards: input.cards.filter(c => c.closed).length, issues: input.issues.length, mutualPairs: pairs.filter(p => p.kind === 'mutual').length, repairablePairs: pairs.filter(p => p.kind === 'repairable').length, openPairs: open.length, archivedPairs: archived.length, cardClasses: count(cards), issueClasses: count(issues)},
    repairable: pairs.filter(p => p.kind === 'repairable').map(p => ({card: p.card.shortLink, issue: p.issue.key, cardUrl: cardUrl(p.card), issueUrl: issueUrl(input.site, p.issue.key), archived: p.card.closed, evidence: p.evidence!})),
    labelChanges: labelChanges(labelSets),
    archive: {pairsWithArchivedCard: archived.length, issueNotDone: archived.filter(p => p.issue.status.id !== done).map(p => ({card: p.card.shortLink, issue: p.issue.key, cardUrl: cardUrl(p.card), issueUrl: issueUrl(input.site, p.issue.key), status: p.issue.status.name}))},
    fields: totals(results),
    prefixRestore: results.filter(r => r.prefixRestore).length,
    footers: {
      cardsToReplace: open.filter(p => notOwnedLast(cardFooter.get(p.card.id)!)).length,
      issuesToReplace: open.filter(p => notOwnedLast(issueFooter.get(p.issue.id)!)).length,
      cardsWithFooter: input.cards.filter(c => cardFooter.get(c.id)!.length).length,
      issuesWithFooter: input.issues.filter(i => issueFooter.get(i.id)!.length).length,
      cardsNotLast: cards.filter(r => { const f = cardFooter.get(r.id)!; return f.length && !f.at(-1)!.last; }),
      issuesNotLast: issues.filter(r => { const f = issueFooter.get(r.id)!; return f.length && !f.at(-1)!.last; }),
      cardsEngineUnreadable: input.cards.filter(c => cardFooter.get(c.id)!.some(f => !f.engineReadable)).length,
      issueFooterRows: input.issues.filter(i => (i.description?.content.at(-1)?.content ?? []).some(n => n.type === 'hardBreak') && issueFooter.get(i.id)!.at(-1)?.last).length,
      issueFooterRowExample: rowExample,
      cardsToAppend: open.filter(p => !cardFooter.get(p.card.id)!.length).length,
      notLastToMove: open.filter(p => cardFooter.get(p.card.id)!.some(f => !f.last) || issueFooter.get(p.issue.id)!.some(f => !f.last)).length
    },
    comments: {cards: sum(input.cards.map(c => c.comments)), issues: sum(input.issues.map(i => i.comments)), cardsWithComments: input.cards.filter(c => c.comments).length, issuesWithComments: input.issues.filter(i => i.comments).length},
    attachments: {cards: sum(input.cards.map(c => c.attachments)), issues: sum(input.issues.map(i => i.attachments)), cardsWithAttachments: input.cards.filter(c => c.attachments).length, issuesWithAttachments: input.issues.filter(i => i.attachments).length},
    proposals: {status, users: {...users, usage}, customFields, labels: proposeLabels(input)},
    records: {cards, issues},
    pairs: results
  };
}
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

// ---------------------------------------------------------------------------------------------
// Report for the owner: totals first, then proposals, then every exception with a link.
// ---------------------------------------------------------------------------------------------
const escaped = (text: string) => text.replace(/([\\[\]*_`<>|])/g, '\\$1');
const md = (text: string) => escaped(short(text, 120));
const linkTo = (record: Pick<ClassifiedRecord, 'ref' | 'title' | 'url' | 'provider'>) => `[${record.provider === 'jira' ? record.ref + ' ' : ''}${md(record.title)}](${record.url})`;
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const classNames: Record<RecordClass, string> = {
  mutual: 'in a mutual pair', repairable: 'repairable by rule (adopted with the evidence stated)', oneSided: 'link on one side only', ambiguous: 'ambiguous (several records claim the same counterpart)',
  outside: 'link to a record outside the board or project', noLink: 'no footer link', security: 'security level (skipped by rule 8)'
};
function outcomeText(o: Outcome): string {
  const parts = [o.toJira && `${o.toJira} to Jira`, o.toTrello && `${o.toTrello} to Trello`, o.held && `${o.held} held`, o.kept && `${o.kept} not written`].filter(Boolean);
  return parts.join(', ') || 'no write';
}

/** Safe text for any file adopt-plan writes: no e-mail address and no em dash. */
export const safeOutput = (text: string) => text.replace(email, '[e-mail]').replace(/\u2014/g, '–');

export function renderReport(plan: AdoptionPlan): string {
  const c = plan.counts, f = plan.footers, lines: string[] = [];
  const out = (...items: string[]) => lines.push(...items);
  const recordsBy = (records: ClassifiedRecord[], k: RecordClass) => records.filter(r => r.class === k);
  const requests = plan.requests.map(r => `${r.provider} ${r.requestsSent} (HTTP 429: ${r.rateLimited}, server errors: ${r.serverErrors}, retries: ${r.readRetries})`).join('; ');
  out(`# Adoption plan: Trello board ${md(plan.board.name)} and Jira project ${plan.project.key}`, '',
    `- Read on ${plan.readAt.slice(0, 16).replace('T', ' ')} UTC with GET requests only: ${requests || 'not recorded'}. Nothing was written to Trello or Jira.`,
    `- Board: [${md(plan.board.name)}](${plan.board.url}). Project: [${plan.project.key} ${md(plan.project.name)}](${plan.project.url}).`,
    '- Everything marked as a proposal needs your confirmation before the flow is enabled.', '',
    '## Totals', '',
    `- Cards: ${c.cards}, of which ${c.archivedCards} archived. Issues: ${c.issues}.`,
    `- Mutual pairs (card and issue link each other in their footers): ${c.mutualPairs}. Pairs repairable by rule: ${c.repairablePairs}. Of these ${c.mutualPairs + c.repairablePairs} pairs, ${c.openPairs} have an open card and ${c.archivedPairs} an archived card.`,
    `- Cards by class: ${Object.entries(c.cardClasses).filter(([, n]) => n).map(([k, n]) => `${classNames[k as RecordClass]} ${n}`).join('; ')}.`,
    `- Issues by class: ${Object.entries(c.issueClasses).filter(([, n]) => n).map(([k, n]) => `${classNames[k as RecordClass]} ${n}`).join('; ')}.`, '',
    `## First cycle for the ${c.openPairs} pairs with an open card`, '',
    'Each line gives the fields that are equal and different, then the writes under the two candidate rules: "Trello leads at adoption" and "the record that changed last wins" (the change time of a record is the card\'s last activity and the issue\'s last update). Held means the engine would refuse that write and show a hold instead.', '');
  const fieldNames: Record<string, string> = {title: 'Title', description: 'Description', status: 'Status (list and Jira status)', people: 'People (card members and assignee)', labels: 'Labels', due: 'Due date'};
  for (const t of plan.fields) {
    const extra = [t.unmapped && `${t.unmapped} not comparable (no mapping)`, t.unreadable && `${t.unreadable} unreadable`].filter(Boolean).join(', ');
    out(`- ${fieldNames[t.field] ?? t.field}: ${t.equal} equal, ${t.different} different${extra ? `, ${extra}` : ''}.${t.different ? ` Trello leads: ${outcomeText(t.trelloLeads)}. Changed last wins: ${outcomeText(t.lastChanged)}.` : ''}`);
  }
  const labels = plan.fields.find(t => t.field === 'labels'), lc = plan.labelChanges;
  const change = (x: LabelChange) => [`${x.issueAdd} added to and ${x.issueRemove} removed from issues`, ...(x.cardAdd || x.cardRemove ? [`${x.cardAdd} added to and ${x.cardRemove} removed from cards`] : [])].join('; ');
  if (labels?.different) out(`- Labels in detail (mapped labels only): Trello leads: ${change(lc.trelloLeads)}. Changed last wins: ${change(lc.lastChanged)}.`);
  out(`- Footers: ${plural(f.cardsToReplace, 'card')} and ${plural(f.issuesToReplace, 'issue')} would get their Unito footer replaced by the engine's footer, one write each. ${plural(f.cardsToAppend, 'card')} without footer would get the engine's footer appended; in ${plural(f.notLastToMove, 'pair')} a footer that is not the last block would be removed where it stands and the engine's footer appended.`,
    `- Title prefix: ${plural(plan.prefixRestore, 'card')} would get the prefix "KEY ⁃ " restored.`, '');
  const notDone = plan.archive.issueNotDone, byStatus = new Map<string, number>();
  for (const row of notDone) byStatus.set(row.status, (byStatus.get(row.status) ?? 0) + 1);
  out(`## The ${c.archivedPairs} pairs with an archived card`, '',
    '- The engine does not sync fields of a pair whose card is archived. Its archive rule sets the issue to Done once and then suspends the pair.',
    `- ${c.archivedPairs - notDone.length} of these issues are Done already. ${plural(notDone.length, 'issue is', 'issues are')} not (${[...byStatus].map(([s, n]) => `${s} ${n}`).join(', ') || 'none'}) and would each get one transition to Done if the archived pairs are adopted.`, '',
    '## Footers', '',
    `- ${f.cardsWithFooter} cards and ${f.issuesWithFooter} issues carry a Unito footer.`,
    `- ${plural(f.cardsEngineUnreadable, 'card footer')} cannot be read by the engine's own parser today (a link title such as "‌" or a leading space); this planner reads them.`,
    `- ${plural(f.issueFooterRows, 'issue footer')} carry extra Unito rows${f.issueFooterRowExample ? ` (for example "${md(f.issueFooterRowExample)}")` : ''}.`,
    `- Footers that are not the last block of the description: ${f.cardsNotLast.length} on cards, ${f.issuesNotLast.length} on issues (listed below).`,
    '- The current engine treats a footer without its ownership marker as human text: it would add its own footer below the Unito footer instead of replacing it. Replacing it needs an adoption step.', '',
    '## What the engine does not do by itself', '',
    '- It pairs only records created after the flow is enabled. The existing pairs reach its state file only through an adoption step that imports them.',
    '- For an imported pair without stored baselines and without a known origin, the engine writes no differing description, status, label, due date or custom field value: it holds the field ("reactivate the pair"). The title waits for a stored title baseline, but the footers do not: the attachment handler installs or refreshes both footers on every active pair, with or without baselines, and would add its footer below a Unito footer. adopt-apply therefore keeps an imported pair suspended (skipped by every handler) until both footers are in the form the engine writes. People follow their own rule. The totals of the two rules above are what an adoption step would write after storing baselines by the chosen rule.',
    '- It reads a card footer only in the exact form it writes; the unreadable card footers counted above need the adoption step to rewrite them.', '',
    '## Comments and attachments (counts only)', '',
    `- Comments: ${plan.comments.cards} on ${plan.comments.cardsWithComments} cards, ${plan.comments.issues} on ${plan.comments.issuesWithComments} issues. Comments are copied only from the time the flow is enabled.`,
    `- Attachments: ${plan.attachments.cards} on ${plan.attachments.cardsWithAttachments} cards, ${plan.attachments.issues} on ${plan.attachments.issuesWithAttachments} issues.`, '');

  const p = plan.proposals, statusName = (id: string) => p.status.statusNames[id] ?? id;
  out('## Proposals for your confirmation', '', '### Status mapping (proposal)', '',
    '- Each open list gets the Jira statuses its paired issues use; the first status is the one a card move sets. A Jira status change moves a card to the first list below that holds the status.');
  for (const list of p.status.lists) out(`- List "${md(list.name)}": ${list.statusIds.length ? list.statusIds.map(statusName).join(', ') : 'no status'} (${list.basis}).`);
  out(`- Done status for archived cards: ${p.status.doneStatusId ? statusName(p.status.doneStatusId) : 'none found'}.`,
    `- Statuses without a list: ${p.status.unassignedStatuses.join(', ') || 'none'}.`,
    `- Pairs per list and status: ${p.status.cooccurrence.map(row => `${md(row.list)} with ${row.status} ${row.pairs}`).join('; ')}.`, '',
    '### User map (proposal, matched by display name)', '');
  for (const user of p.users.users) out(`- ${md(user.displayName)}: board member and assignable Jira user with the same name.${user.displayName === 'Trello' ? ' This is the shared automation account, not a person.' : ''}`);
  out(`- Board members without a Jira match: ${p.users.noMatch.trello.map(md).join(', ') || 'none'}.`,
    `- Assignable Jira users without a board match: ${p.users.noMatch.jira.map(md).join(', ') || 'none'}.`,
    `- Use: ${p.users.usage.map(u => `${md(u.name)} on ${plural(u.records, u.side === 'trello' ? 'card' : 'issue')}`).join('; ')}.`, '',
    '### Custom fields (proposal)', '');
  for (const field of p.customFields.fields) out(`- ${md(field.trello.name)} (${field.trello.type}${field.trello.options.length ? `, options: ${field.trello.options.map(md).join(', ')}` : ''}; set on ${plural(field.trello.cardsWithValue, 'card')}): ${field.jira ? `Jira field ${md(field.jira.name)}; ` : ''}${field.note}.`);
  out(`- Footer fields (shown as rows of the issue footer, as Unito does today): ${p.customFields.footerFields.map(x => md(x.name)).join(', ') || 'none'}.`, '',
    '### Labels (proposal)', '',
    '- A board label becomes the Jira label with spaces replaced by underscores.');
  for (const label of p.labels.board) out(`- "${md(label.name || '(no name)')}" (${label.color ?? 'no colour'}) on ${plural(label.cards, 'card')}: Jira label "${md(label.jiraName)}", on ${plural(label.onIssues, 'issue')}.`);
  out(`- Jira labels without a board label: ${p.labels.jiraOnly.map(l => `${md(l.name)} (${l.issues})`).join(', ') || 'none'}.`, '');

  out('## Exceptions', '');
  out('### Pairs repairable by rule', '');
  for (const r of plan.repairable) out(`- [${r.issue}](${r.issueUrl}) with [card ${r.card}](${r.cardUrl})${r.archived ? ' (archived card)' : ''}: ${escaped(short(r.evidence, 400))}.`);
  if (!plan.repairable.length) out('- None.');
  out('');
  for (const k of ['oneSided', 'ambiguous', 'outside', 'noLink', 'security'] as const) {
    const cards = recordsBy(plan.records.cards, k), issues = recordsBy(plan.records.issues, k);
    out(`### ${classNames[k][0].toUpperCase() + classNames[k].slice(1)}: ${plural(cards.length, 'card')}, ${plural(issues.length, 'issue')}`, '');
    for (const r of [...cards, ...issues]) out(`- ${r.provider === 'trello' ? 'Card' : 'Issue'} ${linkTo(r)}${r.archived ? ' (archived)' : ''}: ${escaped(short(r.detail, 400))}${r.titlePrefix && k !== 'noLink' ? `; title prefix ${r.titlePrefix}` : ''}.`);
    if (!cards.length && !issues.length) out('- None.');
    out('');
  }
  out('### Footer not the last block', '');
  for (const r of [...f.cardsNotLast, ...f.issuesNotLast]) out(`- ${r.provider === 'trello' ? 'Card' : 'Issue'} ${linkTo(r)}${r.archived ? ' (archived)' : ''}.`);
  if (!f.cardsNotLast.length && !f.issuesNotLast.length) out('- None.');
  out('', '### Archived cards whose issue is not Done', '');
  for (const row of notDone) out(`- [${row.issue}](${row.issueUrl}) (${row.status}) with [card ${row.card}](${row.cardUrl}).`);
  if (!notDone.length) out('- None.');
  out('', '## Field differences per open pair', '');
  const differing = plan.pairs.filter(pair => pair.fields.some(field => field.state !== 'equal'));
  for (const pair of differing) {
    out(`- [${pair.issue}](${pair.issueUrl}) and [card](${pair.cardUrl}) "${md(pair.title)}", changed last on ${pair.newer === 'trello' ? 'Trello' : 'Jira'}:`);
    for (const field of pair.fields.filter(x => x.state !== 'equal')) out(`  - ${field.field} ${field.state === 'different' ? 'differs' : field.state === 'unmapped' ? 'is not comparable' : 'is unreadable'}: Trello "${md(field.trello ?? '')}", Jira "${md(field.jira ?? '')}"${field.note ? ` (${md(field.note)})` : ''}.`);
  }
  if (!differing.length) out('- None.');
  return safeOutput(lines.join('\n') + '\n');
}
