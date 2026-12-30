import { useEffect, useState } from 'react';
import { View } from 'react-native';
import {
  onWalkLogsChanged,
  sendWalkLogs,
  walkLogCount,
  walkLogsEnabled,
} from '../lib/walk-logs';
import { useTheme } from '../theme';
import { Icon } from './icon';
import { Divider, T, Tap } from './ui';

/**
 * Settings rows for walk logs (Plan 006): how many are waiting and a Send action. Test builds only
 * (paired with a computer by `npm run demo`); renders nothing in a visitor's app.
 */
export function WalkLogsRows() {
  const { c } = useTheme();
  const [count, setCount] = useState(() => walkLogCount());
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => onWalkLogsChanged(() => setCount(walkLogCount())), []);
  if (!walkLogsEnabled) return null;

  const send = async () => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      const sent = await sendWalkLogs((done, total) =>
        setNote(
          total ? `Sending ${Math.min(done + 1, total)} of ${total}…` : null,
        ),
      );
      setNote(
        sent === 1
          ? '1 log confirmed on your computer.'
          : `${sent} logs confirmed on your computer.`,
      );
    } catch (e) {
      setNote(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
      setCount(walkLogCount());
    }
  };

  return (
    <>
      <View
        style={{
          padding: 16,
          flexDirection: 'row',
          gap: 14,
          alignItems: 'center',
        }}
      >
        <Icon name="footprints" size={22} color={c.textMuted} />
        <View style={{ flex: 1, gap: 2 }}>
          <T v="callout" weight="600">
            {count === 1
              ? '1 walk log on this phone'
              : `${count} walk logs on this phone`}
          </T>
          <T v="caption" color={c.textMuted}>
            Every live walk, with the pressure and floor decisions, for tuning
            floor changes. This test build sends them only to the computer it
            was started from, and only when you tap Send.
          </T>
        </View>
      </View>
      <Divider inset={56} />
      <Tap
        onPress={() => void send()}
        disabled={sending || count === 0}
        accessibilityRole="button"
        accessibilityLabel="Send walk logs"
        style={{
          padding: 16,
          flexDirection: 'row',
          gap: 14,
          alignItems: 'center',
          opacity: sending || count === 0 ? 0.5 : 1,
        }}
      >
        <Icon name="share" size={20} color={c.accentText} />
        <View style={{ flex: 1, gap: 2 }}>
          <T v="callout" color={c.accentText} weight="600">
            {sending ? 'Sending…' : 'Send walk logs'}
          </T>
          {error || note ? (
            <T v="caption" color={error ? c.warning : c.textMuted}>
              {error ?? note}
            </T>
          ) : null}
        </View>
      </Tap>
    </>
  );
}
