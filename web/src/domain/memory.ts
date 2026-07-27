export function timestampToDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

export function dateToTimestamp(date: string): number {
  return Date.parse(`${date}T00:00:00.000Z`);
}

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}
