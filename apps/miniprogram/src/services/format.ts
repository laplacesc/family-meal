/** Format a calendar date without converting it to an instant. */
export function formatDate(date: string): string {
  const [, month, day] = date.split('-').map(Number);
  return month && day ? `${month}月${day}日` : date;
}

/** API and network errors carry a user-facing message; anything else gets the caller's fallback. */
export function errorMessage(error: unknown, fallback = '操作失败，请重试'): string {
  return error instanceof Error && error.message !== '' ? error.message : fallback;
}
