---
name: customer-test
label: Customer Test
description: >-
  Test a product end to end as several realistic customers, then turn what they
  hit into walkthroughs and a short list of grouped issues. Use for customer
  tests, persona tests or new-user run-throughs.
---

# Customer test

Go through a product the way real customers would: arrive, sign up, bring over their old records and do their actual work. Write down everything that blocks, misleads or slows them. The result is a small set of grouped issues in priority order, backed by reports detailed enough for someone else to repeat every problem.

The goal is a smooth experience for customers, so a confusing step counts as a finding even when the software did what it was built to do.

## What to produce

Put everything in one folder, `customer-tests/`, wherever the project keeps shared files. Ask before adding it to a repository, because reports can hold business details.

| File | Purpose |
| --- | --- |
| `<customer>/data/` | The files this customer brings from their old systems |
| `<customer>/report.md` | The result, every finding by severity, what worked, what wasn't reached, what the test created |
| `<customer>/walkthrough.md` | Steps to repeat each finding |
| `<customer>/screenshots/` | Evidence, named by what it shows |
| `combined-priorities.md` | All customers together: groups in the order to fix them |
| Issue tracker | One issue per group of related findings, each with a checklist |

If the person asked for only part of this, such as one customer or no issues, do that part.

## 1. Plan the customers

Read the product's website, docs and code enough to know who it is for. Then choose the customers. Use the ones the person named, otherwise three.

- Make them differ in ways that send them down different paths: type of business, size, country and currency, technical skill, device, and which parts of the product they need.
- Include a small customer with messy records and a large one with volume and several staff roles, if the product serves both.
- Add a real business the person runs or knows, if they offer one. Its real records give totals to check against.

Write a short profile for each: who they are, what they use today, what they need done in their first week, and what would make them give up. List the jobs they must finish, such as "make the first sale" or "invite the bookkeeper". Those jobs are the test plan.

## 2. Check access and safety first

Settle these before any customer starts, and bring everything the person must do to them in **one** request.

- **Where to test.** Prefer staging or a local copy. Test on the live product when the person asks for it, or when sign-up and the real setup are part of the question.
- **Who shares it.** On a live system, real customers use the same servers. Find the health check and its normal response time.
- **Reach.** Open the site in the browser you will use. Check that sign-in, API, maps, payment scripts and other hosts load.
- **Accounts.** Use clearly invented people and reserved addresses such as `example.com`, with the sign-in provider's documented test mode if it has one. Start every workspace name with `TEST`. Plan extra accounts for each staff role.
- **Human checks.** If sign-up asks for proof of a human, stop. Ask the person to create the accounts, or to turn the check off briefly. Tell them the moment it can go back on.
- **Limits.** Without the person's approval, don't make real payments, message real people, publish public pages, change production settings or delete data.

## 3. Build each customer's data

Make the files their old systems would really export, before signing up.

- Match real formats: accounting and shop exports, office spreadsheets, map files, a photo of a notebook page.
- Keep normal mess: title rows above headings, total rows, blank cells, several tabs, mixed spellings, local date and number formats, currency signs, duplicate IDs.
- Size the data to the customer. A large customer needs thousands of rows, plus a small sample of each file.
- Save control totals, such as row counts, sums by year and money totals, so you can prove what came across.
- With real records, read only from sources the person allowed. Replace names, emails, phones and addresses of private people before uploading anything.

## 4. Go through it as the customer

Test one customer at a time on anything shared. Several can prepare data or write up in parallel, but only one should be using the product. On your own local copy, running them together is fine.

Follow the customer's path: website and pricing, sign-up, setup, import, each daily job, staff roles, reports and exports, settings, search, help, and a phone-sized screen. For each job:

1. Try it with only what the customer would know. Don't read the code to find the way through.
2. Record the finding as it happens, with a screenshot, the exact message and the time.
3. If you get past a block using knowledge the customer wouldn't have, record the block first and say how you got past it.
4. Compare the numbers on screen with the control totals, and with each other across pages.
5. Note what works well, so it isn't broken by the fixes.

After recording a finding, you may read the code for the likely cause. Label it as read from the code, and don't present a guess as a cause.

### Keep a shared system healthy

- Use one tab, one page at a time, with pauses. Close pages when idle, because open pages keep calling the server.
- Start imports with a few dozen rows, one at a time. Test volume on a local copy.
- Check health between steps. If it goes well above normal, stop, close the page and wait. If it doesn't recover, stay off and tell the person, with times and what you were running.
- Don't restart or change the server yourself unless the person asks.
- Report a slowdown as its own finding. Say whether the test caused it, might have, or that you don't know.

Move the remaining steps to a local copy of the same version if the live system can't take them. Label those findings "local copy".

## 5. Write the report

Rate each finding by what it does to this customer:

| Severity | Meaning |
| --- | --- |
| Blocker | They can't finish a job they need, or can't switch to the product |
| Major | Wrong information, lost work, or a job that needs a long workaround |
| Minor | Slows or confuses them, but they get there |
| Polish | Wording, layout or small annoyances |

`report.md` contains, in this order:

1. **Status, customer and result.** Say plainly whether this customer would switch today, and why.
2. **Fix first.** Three to five items.
3. **Findings**, numbered once and never renumbered, grouped by severity.
4. **Findings and issues.** A table of finding number, severity and the group issue that covers it, added in step 7.
5. **What worked well.**
6. **Totals checked** against the control totals.
7. **Not finished or not reached**, with the reason.
8. **What this test created:** accounts, workspace and records. Never write passwords in any file.

`walkthrough.md` has one section per finding, under the same number:

```markdown
## 5. The first cash sale is stopped three times

**Severity:** Blocker. **Group:** #12 item 1. **Seen in:** TEST Hill Farm (live)

**What the customer was doing**
**What happened** (exact messages, screenshots)
**Expected**
**Steps to reproduce** (numbered, from a known starting point)
**In the code** (only if checked)
```

Say which steps need a fresh account, such as anything during sign-up. Mark steps you wrote from notes and didn't run again.

## 6. Combine and group

Do this after all customers finish and **before filing anything**. One issue per finding buries the team.

1. Merge findings with the same cause across customers. Keep each customer's details.
2. Group the rest by the outcome someone would fix together, such as "Get a new shop to its first sale". Don't group by severity or by customer.
3. Aim for about 5 to 15 groups. Put small leftovers in one "Polish" group. Keep an outage or slowdown separate.
4. Order the groups by how many customers a problem stops and how badly, then by the person's plans. Ask about plans that change the order, such as a new country.

`combined-priorities.md` has the overall result, the groups as a table (group, items, blockers, who hit it), the most important items, likely quick wins, what worked well, what wasn't tested, and links to each report and walkthrough.

## 7. File the groups

File issues when the person asked for them. Otherwise show the groups and ask once. Follow the repository's labels and conventions.

- Search open and recently closed issues first. If one already covers a group, add to it instead of opening another.
- Give each issue a title that names the outcome, then this body:

```markdown
One or two sentences on what goes wrong for customers.

From the customer tests on <date>. 2 blockers, 3 major, 1 polish. Tick an item when it is fixed.

## Checklist
- [ ] **1. <what should be true>** (Blocker)
- [ ] **2. <what should be true>** (Major)

## Full reports
<details>
<summary>1. <what should be true> (Blocker)</summary>

What the customer was doing, what happened, expected, steps to reproduce,
in the code (if checked), and where to see it (test workspace and finding number).

</details>
```

- Order each checklist by severity. Someone who can't open the report files must be able to fix an item from the issue alone.
- Leave out logins, private links, real people's details and a real business's figures.
- If an issue gets too long for the tracker, move the later reports into a comment on it.
- Add later findings to a group's checklist instead of opening new issues.

Then check coverage: list every finding number from every report and confirm each one is in a group or an existing issue. Fix any gap, and fill in the group column in the reports and walkthroughs.

## 8. Hand over

Reply with whether each customer could switch today, the groups in priority order with links, what wasn't tested, and anything the person must do, such as turning a sign-up check back on.

Keep the test workspaces so the team can repeat the same steps while fixing. Offer to add teammates to them. Clean up only when the person asks, and only what the reports list.

## Test again after fixes

Repeat the walkthrough steps for the fixed items in the same workspace, or a fresh one where the steps need it. Tick an item only after seeing it work in the product. If it still fails, add what happened now to the item. Record new findings in the report with new numbers, and add them to the existing groups.

## Done when

- Every customer has tried every planned job, or the report says why not.
- Every finding has a severity, steps to repeat it and a group.
- The control totals were compared.
- No password or private person's details are in the files or issues.
- All test pages are closed, and the person knows about any setting to turn back on.
