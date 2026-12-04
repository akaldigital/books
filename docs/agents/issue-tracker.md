# Issue tracker

Track issues and specs as local Markdown under `.scratch/`.

## Conventions

- Use one directory per feature at `.scratch/<feature-slug>/`.
- Put the spec at `.scratch/<feature-slug>/spec.md`.
- Put each implementation ticket in its own file at
  `.scratch/<feature-slug>/issues/<NN>-<slug>.md`. Start numbering at `01`.
- Record triage state in a `Status:` line near the top. Use the values in
  [Triage labels](triage-labels.md).
- Append comments and conversation history under `## Comments`.

To publish an item, create its Markdown file in the feature directory. Create
the directory if needed. To fetch a ticket, read its referenced path or find
its issue number in the feature directory.

## Wayfinding

- Keep the map at `.scratch/<effort>/map.md` with Notes, Decisions-so-far,
  and Fog sections.
- Store child tickets in `.scratch/<effort>/issues/<NN>-<slug>.md`. Record the
  question in the body and set `Type:` to `research`, `prototype`, `grilling`,
  or `task`.
- Record blockers with `Blocked by: NN, NN`. A ticket is unblocked when every
  listed ticket has `Status: resolved`.
- Select the first open, unblocked, unclaimed ticket by number. Save
  `Status: claimed` before starting work.
- To resolve a ticket, append `## Answer`, set `Status: resolved`, and add
  a summary and link to the map's Decisions-so-far section.
