import { expect, it } from 'vitest';
import { openingNow } from './hours';

const at = (h: number, m = 0) => new Date(2026, 11, 30, h, m);
it('says until when a place is open, or when it opens', () => {
  expect(openingNow('07:30\u201319:00', at(12))).toEqual({
    text: 'Open until 19:00',
    open: true,
  });
  expect(openingNow('07:30-19:00', at(19))).toEqual({
    text: 'Closed, opens 07:30',
    open: false,
  });
});
it('understands hours past midnight and round the clock', () => {
  expect(openingNow('18:00-02:00', at(1))?.open).toBe(true);
  expect(openingNow('18:00-02:00', at(12))?.open).toBe(false);
  expect(openingNow('00:00-24:00', at(3))?.text).toBe('Open all day');
});
it('shows anything else as the venue wrote it', () => {
  expect(openingNow('Mon-Fri 9 to 5', at(12))).toEqual({
    text: 'Mon-Fri 9 to 5',
    open: null,
  });
  expect(openingNow(undefined, at(12))).toBeNull();
});
