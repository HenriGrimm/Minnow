---
name: page-review
label: Page Review
description: >-
  Walk through every page of a product with its owner, one workflow at a time,
  and track what is reviewed and fixed in a master issue. Use for guided page,
  system or design reviews.
---

# Page review

Go through a whole product together with the person who owns it. You list everything, group it into workflows and prepare each page. They give their thoughts. You turn those thoughts, your own design review and the work already planned into one clear set of changes, and keep track until each page is fixed.

Review whole workflows instead of loose pages. A page can look fine alone and still fail the person who has to get from the first step to the last.

## What to produce

| Item | Purpose |
| --- | --- |
| Inventory | Every page, form and system, each in exactly one workflow |
| Master issue | The review order, and where each page stands in review and fixing |
| Page issues | One per page: everything to change there, including older issues it takes over |

Use the project's issue tracker. If it has none, keep the same content in files in the project. If the person asked for only part of the product, do the same for that part.

## Where are we?

The master issue is the memory of the review. At the start of every session, look for it first. If it exists, read it, compare it with the page issues and pull requests, correct what is out of date, and continue at the next page. Start at step 1 only when there is none.

## 1. Learn the ground rules

Find these out by reading. Ask only about what you can't find.

- **Version.** Which version the person will look at, and how it differs from the newest code. Say so whenever a page differs between the two. If a new version is about to go out, check whether it is live before each sitting.
- **Users.** Who uses the product, in which roles, on which devices.
- **Decisions already made.** Design guide, component guide, earlier reviews, project notes. Don't reopen a settled decision unless the person does. When an earlier list says something is done, check it in the code before you repeat it.
- **Other people's work.** Who else is working in the repository, and how work is claimed.

## 2. List everything

Build the list from the code, starting with the routes and the navigation, then open the product to confirm it. Include what a list of routes misses:

- Forms, popovers and multi-step flows that open on top of a page.
- Tabs and views that change by role, plan, device or type of business.
- Public pages, sign-up, emails, printed documents and exports.
- Settings, imports, notifications, and empty and error states.
- Pages that nothing links to, and links that lead nowhere.

For each entry, record its name on screen, address, source file, who uses it and what it is for. Then count: every route in the code must be in the list, or be marked as left out with a reason.

## 3. Group into workflows

A workflow follows one thing from beginning to end, such as an order from the first visit to delivery and refund. Give each one:

- a name the person would use
- the **path to walk**: the steps in order, from the first to the last
- **try it as**: the roles, devices and kinds of user it must work for
- the pages at each step

- Cross the menu where the work does. Handoffs between areas are where things usually break.
- Give each page one home workflow, where it is reviewed. Other workflows that use it link to it.
- Collect pages that serve everything, such as navigation, search and settings, in a workflow of their own. Review the shared shell and components early, because those changes reach every page.
- When several kinds of user share the same screens, review the screens once, then only what differs for each kind.
- Aim for about 5 to 15 pages in a workflow. Split longer ones at a natural handoff, and review them over several sittings.
- Order by how much users depend on the workflow and how many known problems it has. Move a workflow later if someone is rebuilding it now.

## 4. Open the master issue

Search for an existing one first. Follow the repository's labels and conventions.

```markdown
One or two sentences on what is being reviewed and why.
**42 pages in 6 workflows.** Listed on <date> from <branch> at <commit>.

## Where we are
| # | Workflow | Pages | Reviewed | Fixed | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | <name> | 7 | 0 | 0 | Next |

## How it works
What happens before, during and after each review, what the two ticks mean,
and how other contributors can see that a page is taken.

## Decisions for the whole product
- <date>: <decision>

## 1. <Workflow>
**Path to walk:** <first step> to <last step>
**Try it as:** <roles, devices, kinds of user>
**For the whole workflow:** <planned changes that touch every page>

| Page | Address | Already planned | Page issue | Reviewed | Fixed |
| --- | --- | --- | --- | --- | --- |
| <name> | <address> | <short point> (#12). **In progress:** <point> (PR #34) | | ☐ | ☐ |

## Left out
- <page>: <reason>
```

**Reviewed** means the person has gone through the page and their decisions are written down. **Fixed** means the changes are merged and the person has seen them work. Merged code alone is not fixed. A page that needs nothing gets both ticks.

Update the row, the counts and the status in the same step as the work they describe. Edit the issue body and don't add a comment for each change. Read the body again just before you edit it, because others may have changed it.

Show the person the workflows and the order, then prepare the first one. They can change the order at any time.

## 5. Prepare a workflow

Do this before asking for any thoughts.

1. **Check what is planned.** Search open issues, open pull requests and recent merges for every page in the workflow, by its name, address and source files. Read the matches, because a title often hides several items.
2. **Sort each match:**

   | Match | What to do |
   | --- | --- |
   | Open and unclaimed | Take its items for this page into the page issue |
   | Claimed, or has a pull request | Leave it with its owner and link it |
   | Merged but not in the version on screen | Say it is already fixed |
   | Unclear or conflicts with another | Ask the person during the review |

3. **Walk the path yourself**, start to end, with realistic sample data, as each of the users listed under "Try it as". Use a local copy or staging where you can. On a live product, don't change real records, pay or message anyone without approval.
4. **Review the design of each page** with the questions below, and take a screenshot.

### Design questions

- **Purpose.** Is it clear what this page is for and what to do next?
- **Order.** Does the most used information or action come first? What could go?
- **Flow.** Does it bring along what the last step knew? Does it lead to the next step? Can someone go back or fix a mistake?
- **Words.** Are the labels what these users say? Do errors tell them how to fix the problem?
- **Correctness.** Do totals and statuses agree with the other pages in the workflow?
- **States.** Empty, loading, error, one record, thousands of records, no permission.
- **Consistency.** Does it use the product's own components, spacing and patterns?
- **Access.** Phone width, keyboard, contrast, text size.

## 6. Review it with the person

Open with a short brief on the workflow: the steps, and what goes wrong between them. Then take one page at a time:

```markdown
**<Page>** (2 of 6 in <workflow>): <link or screenshot>
**Already planned:** <issue or PR, one line each, and who has it>
**What I noticed:** <the 3 to 5 most important points>
**Question:** <only if a decision is needed>
```

Then let them talk. Their thoughts are the point of the review, so don't bury them under a long list of your own.

Keep up with them. People often give quick, loose thoughts on one page per message. For each one, acknowledge it in a line, read enough code to find the cause, write the page issue, then reply briefly with what you recorded and end with the next page and what is already planned for it.

**The review only writes issues.** Don't fix anything or make mock-ups while reviewing, unless the person asks. Write the ideas down first.

- Record every thought, in their words where the wording matters. Mark each as a fix, a change, an idea for later or a question.
- Record what they like too, so it is kept, and whether the page needs a polish pass at all.
- When a thought is unclear, say how you read it and carry on. Ask only when the readings lead to different work.
- If you disagree, say so once with the reason, then follow their choice.
- When a thought applies to more pages, add it to **Decisions for the whole product**, open one issue for it, and link that from the page issues.
- If they skip around, follow them, and note which pages are left.
- Finish each page by reading back the list of changes in a few lines. They can correct it at any time.
- Tick **Reviewed** only for a page the person has looked at and given their thoughts on, even if the thought is that it needs nothing.

After the last page, ask one question about the workflow as a whole: what would still slow someone down between the first step and the last?

## 7. Gather the changes in the page issue

Open one issue per page that needs changes. When several pages share one idea or must change together, use one issue for all of them and link it from each row.

```markdown
What this page should do for <who>, in one or two sentences.

Part of #<master>, workflow <name>. Reviewed on <date>.

## Keep
- <what the person likes>

## Changes
- [ ] **1. <what should be true>** (owner)
- [ ] **2. <what should be true>** (from #12)
- [ ] **3. <what should be true>** (design review)

## Details
What happens now, what should happen, where in the code, screenshot.

## Handled elsewhere
- #56, PR #57: <what it covers>, <who has it>

## Ideas for later
```

Someone who missed the review must be able to do the work from this issue alone.

**Taking over older issues.** Copy every item for this page into the page issue with its details, and comment on the old issue with a link to where they went. Close the old issue only when all its items have a new home and the person agreed to that kind of closing. If it covers other pages too, keep it open and mark which items moved. Never take over or close something another person has claimed.

Leave customers' details, logins and business figures out of issues.

## 8. Fix and check

Start fixing when the person says so, usually after a workflow or the whole review is done. Fixed pages get a second look from them.

- Claim the page issue the way the project does before starting.
- Fix shared components first, then the pages that use them.
- Keep one pull request to one page or one workflow, and link the page issue. Follow the project's rules on tests and merging.
- Tick an item after seeing it work in the product. If it still fails, write what happens now.
- When all pages in a workflow are fixed, go through the whole workflow again from start to end. Show the person the result, tick **Fixed** once they have seen it work, and record anything new on the page issue.

## Working efficiently

- Read the list of open issues and pull requests once per workflow, then only what changed.
- Prepare the next workflow while the person looks at the current one. Don't prepare further ahead, because their decisions will change it.
- Don't run test suites during the review itself.

## Done when

- Every page in the inventory is ticked **Reviewed** or listed under **Left out**.
- Every thought the person gave is in a page issue, under the decisions, or marked as an idea for later.
- Every older issue found is taken over, linked or left with its owner, and none is tracked twice.
- Every page is ticked **Fixed**, and each workflow was walked from start to end after its fixes.
