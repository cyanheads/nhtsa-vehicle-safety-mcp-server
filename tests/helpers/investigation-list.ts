/**
 * @fileoverview One complete status-sorted NHTSA investigations response.
 * @module tests/helpers/investigation-list
 */

/** Supply the open IDs. A closed row marks the end of the open list. */
export function investigationList(...openIds: string[]): Response {
  const results = [
    ...openIds.map((nhtsaId) => ({ nhtsaId, status: 'O' })),
    { nhtsaId: 'EA00001', status: 'C' },
  ];
  const count = results.length;
  return Response.json({
    meta: {
      status: 200,
      pagination: { offset: 0, count, total: count, max: 100, sort: 'status', order: 'desc' },
    },
    results,
  });
}
