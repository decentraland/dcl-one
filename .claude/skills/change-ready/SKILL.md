---
name: change-ready
description: Use before sending a behaviour change in this repository for review, and again before pushing a fix for a review finding or replying that one is fixed. Covers code, SQL, configuration, workflows and the tests of any of them.
---

# Check a change before sending it for review

A review finding usually names one site of a wider gap. Find the rest of the gap before you push, so the next review does not have to.

Write the answers to steps 1 to 3 in `.agent-work/` as you go, with the exact evidence, and leave out what does not apply to the change. A row you cannot fill from code you opened is an open item, not a pass. A change that alters no behaviour (prose, formatting, a rename of something nothing outside the code reads) needs only step 5.

Read the instructions of the area you change first (the nearest `AGENTS.md`, the role or guideline it names). Where they say what a pull request may tell or must state about a gap, or where a finding is kept, they win over the lines this file asks for.

**Keep a security problem private**, whether this change causes it or it was already there, and even when the code is public. It is one when somebody can get or do what they should not: a claim credited twice by sending it again, a missing authorization check, access that outlives a sign-out. A reconnect that resends state by design is not. This rule wins over every step below:

- Tell the person you work for and follow [Reporting](../../../rendering/bevy-explorer/docs/guidelines/security.md#reporting) as soon as you find it, even when you will push nothing.
- Put its evidence, trace and location only in the private place that Reporting or the area names. In `.agent-work/`, write only that it was reported, with the rule number when the area has one.
- Publish no fix, test or reproduction of it, in a draft either, until the maintainers agree to it.
- In public, write at most the neutral status the area asks for, such as "blocked, details shared privately".

## 1. State the guarantee

Write one sentence saying what is now true for the user, the caller or the stored data, without naming the function you edited. "Every order email carries the order's currency" is a guarantee; "`formatTotal` takes a currency" is an edit. For a finding, state the guarantee the finding shows is broken, not only the case it quotes.

## 2. List every place it must hold

Search for the value, not only for the function you changed, and give each place a row: `file:line`, whether the guarantee holds there, and the code that shows it.

- **Producers and twins:** every caller, every other entry point that does the same job, and every copy of the logic.
- **The first use:** what runs before the code that sets the value: an effect in a parent or root, a request sent while a component is still loading, a job started before its configuration, the first call after a restart. Then the later uses.
- **Workflows:** each trigger that starts it, the jobs a trigger skips, every reader of an output a skipped job leaves empty, each reader's fallback, and the final gate that decides the result.
- **Consumers:** everything that reads the output: another service, a query, a dashboard or warehouse model, an older client. Compare the exact field name, location and format it reads with what you now send. When you move or rename a field, a consumer still reading the old place is broken even though your side is correct.
- **Consumers outside this repository:** a comment, a description or a field name that says who reads the value is a claim, not evidence. Open the code that reads it.

Account in the pull request description, under Additional Testing Notes, for every field, event, column, header or URL part the change adds, moves, renames or stops sending. Outputs with the same reader and the same proof share a line; name any exception:

`<outputs>: read by <consumer> from <exact field or URL part>; <verified at file:line | verified privately | compatibility unverified | open item, details held privately>`

Give `file:line` only for code in a public repository. For a private consumer, write only the client or team that can be named in public and keep the evidence, the gap and any finding in `.agent-work/`; tell the person you work for about a gap. A private consumer you know breaks is an `open item, details held privately`, never `compatibility unverified`. "No consumer found" is a valid line when it names where you searched.

## 3. Combine the edge cases

Checked one at a time, edge cases pass. List the ones that apply, then walk them in pairs:

- **Repeats:** name each layer that can repeat the work (the person, the HTTP client, a queue or dispatcher, a recovery job). Each one re-enters at a different point, so write down which values it recomputes and which it keeps.
- **Time:** a clock ahead or behind, a day, expiry or window that ends between two attempts.
- **Existing state:** empty, already done, just below and at a limit, written by the previous version.
- **Order:** two at once, late, after a cancel or a sign-out.

Then read every early return and skipped write on the path, and ask what a later attempt needed it to leave behind.

For each layer that can repeat the work, write this trace, once with ordinary values and once with the worst pair from the list. Start it from existing state that takes an early return, when there is one:

| Attempt | Values recomputed | Values kept | Every record after it |
| --- | --- | --- | --- |
| first | | | |
| repeat | | | |

Keep the traces in `.agent-work/`. The description gets one line per layer, or one for layers with the same proof and boundary. A layer without a test is an open item, unless an automated test cannot reach it: then the line names, in place of the test, what stops one, the repeat you did by hand and the result you saw. A hand check counts only when it did the repeat and showed the expected result, and it never replaces a test the area requires.

`<layer> repeats: recomputes <values>; leaves <records> after a repeat across <boundary>; <test name | no automated test because <reason>, checked by hand: <steps and result>>`

Fix a combination that breaks the guarantee. If you cannot fix it here, it stays an open item, however unlikely or harmless it looks, until it is fixed or the person who owns the contract accepts a change to it. A linked follow-up issue lifts the draft requirement for a gap that the base has too and that this change neither worsens, relies on nor claims to fix; keep the proof from the base in `.agent-work/`. The issue must be safe to share publicly and say no more than step 2 and the area allow: for a private consumer, only the client or team that can be named and the status `open item, details held privately`. A private issue does not lift the draft, and its link stays out of the description. The gap itself stays open: the description lists it with the issue link, within those limits, even when the pull request is ready. Where the area's review instructions keep an inherited gap open until it is fixed or decided, as the [worker service review](../../../services/catalyst/docs/worker-services.md#worker-service-review) does, the draft waits for that too; a rule the gap breaks is not such an instruction by itself. A security problem gets neither the issue nor the proof there: it follows the private rule above. Rewording is the answer only when this change's own text claimed more than was ever agreed; correct it everywhere it is written and tell the reviewer. Never reword a wire, authorization or crash/resume contract to fit the code.

## 4. Test where it fails

- Enter through the real entry point (the route, the handler, the command) and assert what leaves the process or stays stored: the serialized request, the rows, the rendered page. Replace only what lies beyond that point. For a workflow, test each trigger's outputs, skipped jobs and gate with a fixture, without publishing.
- A mocked setter, recorder or client shows that it was called. It does not show that the value arrived, or arrived in time.
- Assert the first output as well as the last, and each attempt's state in a repeat.
- Give each repeating layer from step 3 its own test, unless step 3 accepts a hand check for it: retrying inside a worker does not cover a request sent again.
- See the test fail without the fix. If you could not run it, say so.

## 5. Recheck findings and text at the new head

After the last edit and before the push:

- Take every earlier finding on the pull request, resolved ones included, and check it against the new head: fixed, still open, or broken again by this fix.
- Prepare the title and description, and read them with the ADRs, docs and comments the change touches, sentence by sentence against the code. Correct what is no longer true, what is missing, and any claim that holds for only some of the rows in steps 2 and 3.
- List the checks that ran on this head and those that did not.

After the push, update the description and reply on each finding that awaits an answer or whose result changed, with the commit and the test that shows a fix, or the reason, the pending decision or what you could not verify when there is none.

With an open item left that no follow-up issue covers under step 3, the pull request stays a draft that lists it, within what the area's instructions, the security rule above and step 2 allow in public. A consumer you could not open does not hold the review once its line says the compatibility is unverified; one you know breaks does, unless a follow-up issue covers it under step 3. This check replaces no other gate: [engine-pr-ready](../engine-pr-ready/SKILL.md) and [merge verification](../../../docs/pr-merge-verification.md) still apply.
