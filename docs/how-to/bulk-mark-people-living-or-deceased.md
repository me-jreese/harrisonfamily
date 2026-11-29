# How to mark a list of people confirmed living or confirmed deceased

Use this page, as an admin, to put one permanent mark on a whole list of people at once: confirmed deceased with the year unknown, or confirmed living. For the pages and their code, see [Front end](../reference/front-end.md#bulk-edit). For the route behind them, see [API](../reference/api.md).

## Before you start

- You are signed in as an admin. A member who opens the pages sees "this page is for admins." and no form.
- The `lifeStateV1` flag is on. With it off, the pages say "bulk edit isn't available yet." and the settings link is hidden.
- You have the person ids, one per person, as they appear on the person's page. Use at most 500 in one go.

## What each mark does

- **Confirmed deceased, death year unknown.** The person is shown as deceased with no year. The mark is permanent and replaces a confirmed living mark. It never writes a death date. A person who already has a death date recorded is left as they are.
- **Confirmed living.** The person may be shown as living; nobody else is (a profile says "living" only for this mark). The mark is permanent and replaces a confirmed deceased mark. A death date that is already recorded overrides it, so those people are skipped.

## Steps

1. Open settings and pick "bulk edit". It shows only for admins.
2. Pick "confirmed deceased, death year unknown" or "confirmed living".
3. Paste the person ids into the box. Commas, spaces, semicolons and line breaks all work, lower case is fine, and repeats count once. The line under the box shows how many ids it found.
4. Pick "submit". The page asks, for example, "mark 12 people as confirmed living?" Nothing is sent yet.
5. Pick "confirm" to send the list, or "cancel" to go back to the box with your text intact.
6. Read the result. It says how many people were marked, how many were already marked, and, for confirmed living, how many have a death date and were skipped. It lists the ids that were not found and the entries that are not valid ids, so you can fix them and send those again.
7. Pick "mark more" to clear the box and start another list, or "back to bulk edit" to choose the other mark.

If a request fails, a plain line says why and your list stays in the box. A list of more than 500 ids is refused before it is sent: split it.

## Undo

- To take the mark off one person, untick it in the edit years form on that person's page.
- To flip a whole list, run the same list through the opposite option. Each mark replaces the other.
- A person with a recorded death date keeps that date either way.

## Check

- Open a marked person's page: the status line matches the mark.
- Run the same list again: every id now reads "already marked".
