import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import type { TimingSummary } from '@turn/positioning-runtime';
import {
  describeReading,
  frameSummary,
  keepReading,
  watchFrames,
  type SmoothnessReading,
} from '../lib/smoothness';
import { useTheme } from '../theme';
import { T } from './ui';

/**
 * The smoothness meter's line on the venue screen (Settings > This phone > Smoothness meter).
 * It re-renders itself once a second and nothing else, logs a line every ten seconds for the
 * developer console, and keeps the last reading for Settings when the venue is closed.
 */
export function SmoothnessMeter({
  venueId,
  positioning,
  top,
}: {
  venueId: string;
  /** Time per motion event of the live session, when it runs. */
  positioning: () => TimingSummary | null;
  top: number;
}) {
  const { c } = useTheme();
  const [text, setText] = useState('Measuring…');
  const positioningRef = useRef(positioning);
  positioningRef.current = positioning;
  useEffect(() => {
    const stop = watchFrames();
    let latest: SmoothnessReading | null = null;
    let ticks = 0;
    const timer = setInterval(() => {
      const reading: SmoothnessReading = {
        at: Date.now(),
        venueId,
        frames: frameSummary(),
        positioning: positioningRef.current() ?? latest?.positioning ?? null,
      };
      latest = reading;
      const line = describeReading(reading);
      setText(line);
      if (++ticks % 10 === 0) console.log(`[turn-smoothness] ${line}`);
    }, 1000);
    return () => {
      clearInterval(timer);
      stop();
      if (latest?.frames) keepReading(latest);
    };
  }, [venueId]);
  return (
    <View
      pointerEvents="none"
      style={{ position: 'absolute', top, left: 0, right: 0 }}
    >
      <View
        style={{
          alignSelf: 'center',
          paddingHorizontal: 10,
          paddingVertical: 3,
          borderRadius: 10,
          backgroundColor: c.surface,
          opacity: 0.92,
        }}
      >
        <T v="micro" color={c.textMuted} lines={1}>
          {text}
        </T>
      </View>
    </View>
  );
}
