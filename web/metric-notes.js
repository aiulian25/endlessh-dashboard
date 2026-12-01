/* Descriptions of sampled counters; all numeric activity semantics stay server-owned. */
export const CONNECTION_TIME_NOTE = 'Connection time sums connection-seconds across concurrent connections and can exceed wall-clock time.';
export const CUMULATIVE_NOTE = 'Row values are retained cumulative totals per machine/IP, including undated imports; the range selects rows, not per-IP window deltas. * marks undated imported or legacy history.';

export function activityLabel(status) {
  if (status === 'trapped') return 'Recently active';
  if (status === 'gave_up') return 'No recent measured activity';
  return 'Activity time unknown';
}
export function activityNote(seconds) {
  const threshold = Number(seconds);
  const value = Number.isFinite(threshold) && threshold > 0
    ? threshold.toLocaleString(undefined, { maximumFractionDigits: 9 }) + ' s'
    : 'unknown';
  return `Recent-activity threshold: ${value} (2× scrape interval). First-import activity time is unknown.`;
}

// The reference shown under Settings → Docs, one card per section.
export const DOCS_SECTIONS = [
  {
    title: 'Activity',
    entries: [
      ['Recently active IPs', 'Distinct IPs with positive measured counter growth within the recent-activity threshold. This estimates sampled activity, not simultaneous sessions or people: one IP can represent several connections or people.'],
      ['Recent-activity threshold', 'Twice the scrape interval set on the server. A healthy machine also turns stale once its last successful scrape is older than this.'],
      ['No recent measured activity', 'No counter growth within the threshold. It does not establish a disconnect.'],
      ['Activity time unknown', 'Counters a machine already reported when it was first scraped are imported without an activity date, until measured growth follows.'],
    ],
  },
  {
    title: 'Totals and time',
    entries: [
      ['Cumulative totals', 'Cumulative time and bytes cover dashboard history across the selected machines.'],
      ['Attacker rows', CUMULATIVE_NOTE],
      ['Connection time', CONNECTION_TIME_NOTE],
      ['Window totals', 'Recorded subtotals of sampled counter deltas in the range; counter events are timed only between samples. Intervals with incomplete or unknown observations are shaded on the charts, and recovery timing may extend into earlier intervals.'],
    ],
  },
  {
    title: 'Machines and attackers',
    entries: [
      ['IP counts', 'Counts are distinct IPs per machine. An IP can appear on several machines, so per-machine counts need not add up to the overall distinct-IP count.'],
      ['Machine health', 'Degraded, down, stale, disabled and never-scraped are separate states. A machine that stops answering keeps its last readings on screen.'],
      ['Attackers range', 'Range: measured activity selects rows by their last measured counter growth. Range: exporter observation selects rows the exporter still reports, including unchanged samples and undated imports.'],
      ['Country counts', 'Distinct IPs across the selected machines and the chosen range and basis, before search and status filters.'],
      ['Dates and ranges', 'Dates use UTC. A range includes its start and excludes its end.'],
    ],
  },
];
