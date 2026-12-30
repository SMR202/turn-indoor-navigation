import { describe, expect, it } from 'vitest';
import {
  darkColors,
  darkMap,
  lightColors,
  lightMap,
  type ThemeColors,
} from './tokens';

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

const surfaces = ['background', 'surface', 'surfaceRaised', 'sunken'] as const;
const words = [
  'text',
  'textMuted',
  'textSubtle',
  'accentText',
  'success',
  'warning',
  'danger',
] as const;

describe.each<[string, ThemeColors]>([
  ['light', lightColors],
  ['dark', darkColors],
])('%s theme', (_, c) => {
  it.each(words)('%s reads at 4.5:1 on every surface', (word) => {
    for (const on of surfaces)
      expect(
        contrast(c[word], c[on]),
        `${word} on ${on}`,
      ).toBeGreaterThanOrEqual(4.5);
  });
  it('reads on its own soft fills and on the accent', () => {
    for (const [word, soft] of [
      ['success', 'successSoft'],
      ['warning', 'warningSoft'],
      ['danger', 'dangerSoft'],
      ['accentText', 'accentSoft'],
      ['onAccent', 'accent'],
      ['onAccent', 'accentPressed'],
    ] as const)
      expect(
        contrast(c[word], c[soft]),
        `${word} on ${soft}`,
      ).toBeGreaterThanOrEqual(4.5);
  });
});

describe('map colours', () => {
  it.each([
    ['light', lightMap],
    ['dark', darkMap],
  ])('%s: labels at 4.5:1, dot and route at 3:1 on the floor', (_, m) => {
    expect(contrast(m.label, m.circulation)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(m.labelMuted, m.circulation)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(m.dot, m.circulation)).toBeGreaterThanOrEqual(3);
    expect(contrast(m.route, m.circulation)).toBeGreaterThanOrEqual(3);
  });
});
