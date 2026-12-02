// [MOCK] Simulated clock. Times are Chicago wall-clock time stored in UTC
// fields, so there is no timezone math. Business hours: Mon–Fri 09:00–17:00.
// The engine only acts during business hours, so nobody gets called at 2am.

export const START = new Date("2026-11-30T08:00:00Z"); // Monday, before opening
const OPEN = 9;
const CLOSE = 17;

const isWeekday = (d: Date) => d.getUTCDay() >= 1 && d.getUTCDay() <= 5;

/** The same instant if the office is open, else the next 09:00 on a weekday. */
export function nextOpen(d: Date): Date {
  const t = new Date(d);
  if (isWeekday(t) && t.getUTCHours() >= OPEN && t.getUTCHours() < CLOSE) return t;
  if (t.getUTCHours() >= CLOSE || !isWeekday(t)) t.setUTCDate(t.getUTCDate() + 1);
  t.setUTCHours(OPEN, 0, 0, 0);
  while (!isWeekday(t)) t.setUTCDate(t.getUTCDate() + 1);
  return t;
}

export function addBusinessHours(d: Date, hours: number): Date {
  let t = nextOpen(d);
  let left = Math.round(hours * 60);
  for (;;) {
    const close = new Date(t);
    close.setUTCHours(CLOSE, 0, 0, 0);
    const room = (close.getTime() - t.getTime()) / 60000;
    if (left < room) return new Date(t.getTime() + left * 60000);
    left -= room;
    t = nextOpen(close);
  }
}

export const addBusinessDays = (d: Date, days: number) => addBusinessHours(d, days * 8);
export const addMinutes = (d: Date, m: number) => new Date(d.getTime() + m * 60000);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number) => String(n).padStart(2, "0");

export const stamp = (d: Date) =>
  `${DAYS[d.getUTCDay()]} ${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

/** Human date used in patient messages, e.g. "Thursday, December 3". */
export const longDate = (d: Date) =>
  `${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
