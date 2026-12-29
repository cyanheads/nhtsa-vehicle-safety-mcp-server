/**
 * @fileoverview SGO fixture restricted to the columns read by the server plus a private sentinel.
 * @module tests/helpers/crash-csv
 */
const row = {
  'Report ID': '123-456',
  'Report Version': '1',
  'Report Type': '5-Day',
  'Reporting Entity': 'Example, Inc.',
  'Same Incident ID': 'shared',
  'Automation System Engaged?': 'ADAS',
  Make: 'Honda',
  Model: 'Accord',
  'Model Year': '2003',
  'Incident Date': 'APR-2022',
  State: 'WA ',
  City: 'Seattle',
  'Crash With': 'Vehicle',
  'Highest Injury Severity Alleged': 'Serious W/O Hospitalization',
  Narrative: 'First line,\nsecond "line".',
  'Narrative - CBI?': ' ',
  'Investigating Officer Email': 'private@example.org',
};
/** Only the current files carry this column. Naming it on one row adds it to the file. */
type Fields = Partial<typeof row & { 'Engagement Status': string }>;

/** Encode a header and zero or more records, quoting embedded line breaks and quotes. */
export function crashCsv(rows: Fields[] = [{}]): string {
  const columns = [...new Set([row, ...rows].flatMap((fields) => Object.keys(fields)))];
  return [
    columns.join(','),
    ...rows.map((fields) => {
      const cells = new Map(Object.entries({ ...row, ...fields }));
      return columns
        .map((column) => `"${(cells.get(column) ?? '').replaceAll('"', '""')}"`)
        .join(',');
    }),
  ].join('\r\n');
}
