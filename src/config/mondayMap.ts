/**
 * monday.com board column ids for the "Alumni Bot · Tasks" board.
 * The board and its columns are created by hand once; fill the real column ids in on site.
 * See src/sync/monday.ts and docs/design.md §4a.
 */
export const mondayMap = {
  columns: { status: "status", type: "text_type", priority: "text_priority", localId: "text_local_id" },
  statusLabels: { open: "Open" },
} as const;
