/** Students are in India: "today" and streaks follow the Asia/Kolkata calendar day, not UTC. */
const IST_MS = 5.5 * 3_600_000;

export const istDateString = (d: Date): string => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);

/** The instant an IST calendar day starts (as a UTC Date). */
export const istDayStart = (ymd: string): Date => new Date(new Date(`${ymd}T00:00:00.000Z`).getTime() - IST_MS);

export const istDayStartOf = (d: Date): Date => istDayStart(istDateString(d));

/** Midnight (India) that ends the IST day `d` falls in: the start of "the second day". */
export const nextIstMidnight = (d: Date): Date => new Date(istDayStartOf(d).getTime() + 86_400_000);

/** "14 Dec, 7:00 PM" in India time (for notification text, which is plain text). */
export function istLabel(d: Date): string {
  const x = new Date(d.getTime() + IST_MS);
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][x.getUTCMonth()];
  const h = x.getUTCHours();
  return `${x.getUTCDate()} ${mon}, ${h % 12 || 12}:${String(x.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
