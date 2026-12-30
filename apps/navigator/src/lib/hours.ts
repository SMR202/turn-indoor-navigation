/**
 * What opening hours mean right now. Venues type hours as free text; only a plain daily range
 * ("07:30-19:00", "9:00 – 17:00") is understood, anything else is shown as written.
 */
export function openingNow(
  hours: string | undefined,
  now = new Date(),
): { text: string; open: boolean | null } | null {
  const raw = hours?.trim();
  if (!raw) return null;
  const m = /^(\d{1,2}):(\d{2})\s*[-\u2013\u2014]\s*(\d{1,2}):(\d{2})$/.exec(
    raw,
  );
  if (!m) return { text: raw, open: null };
  const [h1, m1, h2, m2] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
  ];
  if (h1 > 24 || h2 > 24 || m1 > 59 || m2 > 59)
    return { text: raw, open: null };
  const from = h1 * 60 + m1;
  const to = h2 * 60 + m2;
  const t = now.getHours() * 60 + now.getMinutes();
  const clock = (h: number, min: number) =>
    `${String(h % 24).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  if (to - from >= 24 * 60 || from === to)
    return { text: 'Open all day', open: true };
  // Past midnight ("18:00-02:00") the range wraps.
  const open = to > from ? t >= from && t < to : t >= from || t < to;
  return open
    ? { text: `Open until ${clock(h2, m2)}`, open }
    : { text: `Closed, opens ${clock(h1, m1)}`, open };
}
