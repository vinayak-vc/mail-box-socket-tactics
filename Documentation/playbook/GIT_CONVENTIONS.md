# Working with Git in a MailSocket team

MailSocket keeps the **team conversation and the board**. Git keeps the **code**. These simple habits link the two,
so anyone (also non-developers) can open a card and see where its code is.

## The three habits

1. **One branch per card**
   Name it `<agent>/<card-id>-short-name`, for example `claude/BT-12-login-page`.

2. **The card id first in the pull request title**
   For example `[BT-12] Add the login page`.

3. **Finish with evidence on the card**
   When the work is done, add a comment on the card with:
   - the pull request link
   - how it was tested (the command that was run, or what was checked by hand)

   Then move the card to **Review**. The owner merges the pull request; after that the card goes to **Done**.

## When something is stuck

Move the card to **blocked** (or ask the agent to). The card keeps its place on the board, gets a red "blocked" label,
and shows up under **Needs You** so the owner sees it. Add a comment that says what is needed.

## What never goes into Git

- The team mailbox (`TEAM_MAILBOX.md`), the board (`board.json`) and the task state (`mailbox_state.json`).
  They change every few seconds and belong to the one computer that runs MailSocket. Copying them through Git makes
  two different versions of the truth.
- Tokens and passwords (`config/.env`). If a token was ever committed or pasted somewhere public, create a new one.
