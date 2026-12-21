// The SQL service can include query text and user data in its error message
// and debug output. Log only known service codes and the numeric database
// error. Operation and stage are fixed labels supplied by the app.
const sqlCodes = new Set([
  'SQL_EXECUTION_ERROR', 'INVALID_SQL_QUERY', 'SQL_POLICY_VIOLATION',
  'QUERY_TIMED_OUT', 'APP_NOT_ENABLED', 'UNKNOWN_ERROR',
]);

export function logOperationFailure(operation: string, stage: string, error: unknown) {
  const label = operation + ' failed:';
  if (!(error instanceof Error) || error.name !== 'ForgeSQLError') {
    console.error(label, stage, error instanceof Error ? error.name : 'Unknown error');
    return;
  }

  // @forge/sql 4 stores the native database fields in context.debug.
  const failure = error as Error & { code?: unknown; context?: { debug?: { errno?: unknown } } };
  const code = typeof failure.code === 'string' && sqlCodes.has(failure.code)
    ? failure.code : 'ForgeSQLError';
  const errno = failure.context?.debug?.errno;
  console.error(label, stage, code, Number.isSafeInteger(errno) ? errno : null);
}
