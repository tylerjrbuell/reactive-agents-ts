/**
 * SQL list of the stored run statuses of a run that has not ended: running (`live`), or held at a
 * human gate (`RunPaused`: a tool approval or a `request_user_input` question). A held run is not
 * running, but it is not settled either: retention, loop-stop scans and model stats skip it like a live one.
 */
export const OPEN_RUN_STATUSES_SQL = "('live', 'awaiting-approval', 'awaiting-interaction')";
