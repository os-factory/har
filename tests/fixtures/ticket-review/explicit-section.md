# Problem

Users cannot export their data.

## Proposal

- Add an export button
- Use CSV

## Acceptance criteria

- [ ] Clicking **Export** downloads a CSV of the user's records.
  - Columns match the table view
- [x] The export respects the active filters.
- Large exports (>10k rows) stream instead of buffering
  in memory.
- ~~Excel export~~

## Notes

- [ ] Unrelated follow-up task, not a criterion

+++ Agent notes

- [ ] internal note that must be ignored

+++
