// @ts-check
/**
 * Purges client_diagnostic_logs rows older than retentionDays (default 14 days).
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {number} [retentionDays=14]
 * @returns {Promise<number>} Number of deleted rows
 */
export async function purgeExpiredClientDiagLogs(client, retentionDays = 14) {
  const days = Math.max(1, Math.min(365, Math.floor(Number(retentionDays) || 14)));
  const res = await client.query(
    `DELETE FROM client_diagnostic_logs
     WHERE created_at < now() - ($1::int * interval '1 day')`,
    [days]
  );
  return res.rowCount || 0;
}
