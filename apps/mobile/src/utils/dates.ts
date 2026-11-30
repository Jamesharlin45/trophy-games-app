/** Local calendar-day helpers. The history API uses the phone's timezone
 * offset, so the selected day must be built from local date parts too (not
 * `toISOString()`, which would shift the day near midnight). */

export function localDayKey(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}
