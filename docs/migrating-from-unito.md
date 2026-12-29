---
title: Migrating from Unito
summary: Zero-duplication migration from Unito using read-only dry runs, conflict rules, paced footer handoff, and custom footer markers.
---

# Migrating from Unito

You can move a board from Unito to JT Sync without creating a single duplicate card or issue. JT Sync does not start from zero: it reads the links Unito left between your cards and issues, takes over exactly those pairs, and continues from there.

The order of events protects you:

- Planning and the dry run **only read**. You see every pair and every planned change before anything is written
- Nothing is written until you confirm that Unito is switched off for the board
- JT Sync adopts only pairs it can prove. Everything unclear is held and listed with the reason, and you decide

The whole migration happens in the wizard at `/flows/new` (**Add flow**). Migrate one board at a time. Unito can keep running for your other boards.

## Before you start

- Complete the first-run setup at `/setup`
- The sync account needs access to the board and the project. A [dedicated sync account](credentials.md#use-a-dedicated-sync-account) is recommended
- Leave the Unito flow running for now. You switch it off in step 3

## 1. Plan and dry run (read-only)

In the wizard, choose the board and the project (**Board & Project**) and check the proposed mappings for lists and statuses, people, labels and fields (**Review Mappings**). Then start the **Adoption Dry Run**.

The dry run does two things:

1. **Adoption plan.** It reads every card of the board and every issue of the project and works out which card belongs to which issue, from the footer links in their descriptions
2. **Dry run of the adoption.** For every pair it compares all synced fields and works out what the first sync would write

Both parts send `GET` requests only. The reader they use refuses every other request before it reaches the network, no state file is opened, and nothing is written to Jira or Trello. You can run the dry run as often as you like, also while Unito is still syncing.

Until you go live, the flow exists only as a stopped draft. **Discard Draft** removes it again. Your board and project were never written to.

## 2. Review the result

The dry run summary shows what JT Sync found. Take the time to read it.

**Matched pairs.** The card links the issue and the issue links the card. These are adopted as they are.

**Repairable pairs.** The link is not clean on both sides, but exactly one pairing is possible, for example the issue links the card, the card has no footer, its title carries the issue key, and nothing else claims either record (or a card copied from a template carries a stale footer or foreign key prefix while the issue and remaining proof uniquely identify the pair). JT Sync adopts these too and states the evidence for each one, so you can check it.

**One-sided links.** Only one side links the other and the evidence is not enough to be sure. These are not adopted automatically. If you know the two records belong together, add them as a manual pair.

**Manual pairs.** Pairs you confirm yourself in the wizard: a card and an issue key. Your word alone is not enough: a manual pair is accepted only with evidence in the records, either the card's footer links the issue, or the card title carries the issue key and the issue's footer links the card. A pair whose records are ambiguous is skipped.

**Held and ambiguous items.** Several records claim the same counterpart without a mutual link to settle it, a link points to another board, project or Jira site, or an issue has a security level. When several cards claim the same issue but the issue's own footer links one of them, that mutual pair is adopted while the other cards stay held. For anything ambiguous, JT Sync does not guess: those records are not adopted and not written, and each is listed with its reason. You can clean them up in Jira or Trello and run the dry run again, or leave them out.

**Cards and issues without any link** were never synced. They stay as they are. After go-live, only records created from then on get a counterpart, so a backlog that was never synced does not suddenly appear on the other side.

**Archived cards.** Choose what happens to pairs whose card is archived: *Store suspended* (the pair is remembered but not synced; the default) or *Skip* (left out).

### The conflict rule

Where a card and its issue differ at this moment, for example a title edited on one side while Unito was paused, one side has to win once. You choose the rule, and the dry run shows how many fields each choice would write in each direction:

- **Trello leads** (`trello-leads`, the default): differing fields take the value from the card. Predictable, and the right choice when your team works mainly on the board
- **Last change wins** (`last-change-wins`): per pair, the side that was changed last wins. Use it when both sides are edited by hand

To compare the two, select the other rule under **Adoption options** and run the dry run again: the summary then shows the counts for that rule. The dry run also shows fields that would not be written at all, for example a description whose formatting the other side cannot carry. Those are held, never flattened.

The rule applies to this first alignment only. From then on, every field is synced by comparing both sides with the last agreed value.

## 3. Switch off Unito for this board

Now, and not earlier, open Unito and switch off the flow that syncs this board (pause or delete it). Wait until it has finished its current run.

Two tools must never sync the same board at the same time. They would answer each other's changes. This is why JT Sync asks for the next step explicitly.

If time passed since your dry run, run it again so you review the current state. JT Sync insists on this anyway: it activates only the exact plan you reviewed, and it refuses when the plan changed.

## 4. Confirm and go live

In **Confirm & Go Live**, tick **I have switched off any previous sync tool (e.g., Unito) for this board** and activate the flow. JT Sync then:

1. **Reads the board and the project again.** The plan only proposes; the fresh read decides. A pair that changed in a way that breaks the proof is held, not adopted
2. **Imports the pairs** into its state. Every pair starts suspended, so the engine does not touch it yet
3. **Replaces the footers.** In both descriptions, the unmarked footer link Unito wrote is replaced by JT Sync's own footer, whose link carries the ownership marker `#jt-sync-v1:`. The text above the footer stays exactly as it was: the write is refused unless the new description is the old one, unchanged, with the new footer. On Jira the edit is sent without notifications where Jira allows it, so watchers do not receive a wave of e-mails
4. **Releases each pair** to the engine once both of its footers are in place
5. **Starts continuous sync** and waits for the first completed cycle

The footer replacement is paced. Every write goes through the same write gate and request budget as normal operation, in batches of at most 40 per cycle, and backs off when Jira or Trello ask for it. A large board takes a few minutes. You can watch the progress line by line.

If a run stops partway through (rate limit, network error, restart) or the 40-write first-cycle release budget defers some pairs to a second run, nothing is lost. Unfinished pairs stay suspended with the reason shown, and pairs already adopted are recognised and skipped on the next run:

- **If the first go-live stopped before the flow started:** use **Try again** in the wizard, or open the flow page, run **Complete adoption**, and then **Start flow** (Complete adoption leaves a stopped flow stopped).
- **If the flow is already running with deferred pairs or reopened archived cards:** open the flow page and use **Complete adoption** (it stops the flow briefly, lifts a flow-breaker pause if set, finishes the remaining pairs, and restarts the flow).

### After go-live

- The flow page shows the pairs, the holds and every write
- Held items are listed with their reason. A suspended pair can be reactivated from the flow page once its cause is fixed: both current sides become the new baseline, and nothing is written
- Keep the Unito flow switched off. Once you are satisfied, delete it in Unito

### Going back

JT Sync changed two things: the footer link in each description, and its own state file. To stop, pause or stop the flow in the web UI. Your cards and issues keep all their content. JT Sync does not restore the previous footers, so plan the move as one-way for a board, and use the dry run, not a trial activation, to gain confidence.

## 5. Coming from another footer marker

The ownership marker is the short name in a footer link, after the `#`. JT Sync writes `jt-sync-v1` by default and treats footers with that marker as its own.

If your records already carry footers with a different marker, for example from an earlier installation that used a custom marker such as `my-org-sync-v1`, tell JT Sync to accept it. It then reads those footers as its own instead of treating them as foreign links, and rewrites each one to the current marker the next time it writes that footer.

**For the whole server:** open `/setup`, expand **Advanced: footer ownership marker** under **Instance settings**, and add the marker under **Also accepted markers**. Or set the environment variable:

```sh
JT_SYNC_ACCEPTED_FOOTER_MARKERS=my-org-sync-v1
```

Several markers are separated by commas, at most 8. New flows copy this list when they are created.

**For one flow:** set it in the flow's `config.json`:

```json
"footer": {
  "marker": "jt-sync-v1",
  "acceptedMarkers": ["my-org-sync-v1"]
}
```

Rules for markers: 3 to 32 characters, lower-case letters, digits and hyphens, never `jira` or `trello`.

Keep `marker` at its default unless you have a reason to change it. A reason would be two JT Sync servers that must not adopt each other's records: give each its own marker (`JT_SYNC_FOOTER_MARKER`).

Then add the board as usual at `/flows/new`. The dry run shows the pairs found through the accepted marker like any others.
