import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  FadeIn,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { motion } from '@turn/design';
import { shadow, useTheme } from '../theme';

/** Where a flick would coast to (a scroll view's own deceleration, 0.998 a millisecond). */
const COAST = 0.998;
/** Give at the ends: follows the finger less and less, never more than this many pixels. */
const GIVE = 70;

/**
 * Draggable bottom sheet with snap points (visible heights in px, ascending). It is one sheet for
 * the whole screen: new content and new snap points move it from where it is, so nothing pops.
 * Below the top snap the whole sheet drags; at the top the list scrolls, and pulling down from the
 * top of the list takes the sheet with it.
 */
export function Sheet({
  snaps,
  index,
  onIndex,
  height,
  visible,
  contentKey,
  label,
  header,
  children,
  bottomInset,
}: {
  snaps: number[];
  index: number;
  onIndex: (i: number) => void;
  /** Tallest the sheet ever gets on this screen, the same for every content. */
  height: number;
  /** Written every frame with the height that shows, for controls that ride on the sheet. */
  visible?: SharedValue<number>;
  /** Changes with the content: the new content fades in and starts at its top. */
  contentKey: string;
  /** What the sheet holds, for screen readers. */
  label: string;
  header?: ReactNode;
  children?: ReactNode;
  bottomInset: number;
}) {
  const { c, dark } = useTheme();
  const full = Math.max(height, ...snaps);
  const offset = (i: number) =>
    full - snaps[Math.max(0, Math.min(snaps.length - 1, i))]!;
  const y = useSharedValue(
    // Starts from whatever stood here before (the guidance panel), else in place.
    visible && visible.value > 0 ? full - visible.value : offset(index),
  );
  const start = useSharedValue(0);
  /** The stop a flick is already on its way to, with the finger's own speed. */
  const flicked = useRef<number | null>(null);
  const snapKey = snaps.join(',');
  useEffect(() => {
    const underWay = flicked.current === index;
    flicked.current = null;
    if (!underWay) y.value = withSpring(offset(index), motion.spring.sheet);
  }, [index, snapKey, full]);
  useAnimatedReaction(
    () => full - y.value,
    (v) => {
      if (visible) visible.value = v;
    },
    [full, visible],
  );
  const offsets = snaps.map((_, i) => offset(i));
  const settle = (i: number) => {
    if (i === index) return;
    flicked.current = i;
    onIndex(i);
  };
  // A function, because the Worklets compiler refuses `{ ...config, enabled }` in the hook call (or
  // behind a name) and then the whole app does not bundle.
  const panConfig = (
    enabled: boolean,
    downOnly: boolean,
  ): Parameters<typeof usePanGesture>[0] => ({
    enabled,
    // Before the list's own scrolling claims the touch (8 px).
    activeOffsetY: downOnly ? 5 : [-5, 5],
    ...(downOnly ? { failOffsetY: -3 } : {}),
    onActivate: () => {
      'worklet';
      // Catch the sheet where it is, also while it is still moving.
      cancelAnimation(y);
      start.value = y.value;
    },
    onUpdate: (e) => {
      'worklet';
      const max = offsets[0]!;
      const next = start.value + e.translationY;
      const over = next < 0 ? -next : next > max ? next - max : 0;
      const give = (over * GIVE * 0.55) / (GIVE + 0.55 * over);
      y.value = next < 0 ? -give : next > max ? max + give : next;
    },
    onDeactivate: (e) => {
      'worklet';
      const projected = y.value + ((e.velocityY / 1000) * COAST) / (1 - COAST);
      // A flick goes one stop, however hard; a slow drag goes to the nearest.
      let from = 0;
      for (let i = 1; i < offsets.length; i++)
        if (
          Math.abs(offsets[i]! - start.value) <
          Math.abs(offsets[from]! - start.value)
        )
          from = i;
      let best = from;
      for (let i = 0; i < offsets.length; i++)
        if (
          Math.abs(offsets[i]! - projected) <
          Math.abs(offsets[best]! - projected)
        )
          best = i;
      if (Math.abs(e.velocityY) > 300)
        best = Math.max(from - 1, Math.min(from + 1, best));
      y.value = withSpring(offsets[best]!, {
        ...motion.spring.sheet,
        velocity: e.velocityY,
      });
      scheduleOnRN(settle, best);
    },
  });
  const atTop = index === snaps.length - 1;
  const [listAtTop, setListAtTop] = useState(true);
  useEffect(() => setListAtTop(true), [contentKey, atTop]);
  // A gesture object attaches to one detector, so the header and the body each get their own. At
  // the top the body's drag is switched off rather than its detector removed: removing it changed
  // the tree around the list, so React rebuilt the whole list (and lost its scroll) at that snap.
  const pan = usePanGesture(panConfig(true, false));
  const bodyPan = usePanGesture(panConfig(!atTop || listAtTop, atTop));
  const a = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  const move = (by: number) => {
    const next = Math.max(0, Math.min(snaps.length - 1, index + by));
    if (next !== index) onIndex(next);
  };
  const body = (
    <ScrollView
      key={contentKey}
      scrollEnabled={atTop}
      // Browsers claim a finger for scrolling before any gesture sees it: at the top of the list
      // only scrolling further down is theirs, so pulling down still moves the sheet.
      style={
        Platform.OS === 'web' && atTop && listAtTop
          ? ({ touchAction: 'pan-down' } as object)
          : undefined
      }
      bounces={false}
      overScrollMode="never"
      showsVerticalScrollIndicator={false}
      scrollEventThrottle={32}
      onScroll={(e) => {
        const top = e.nativeEvent.contentOffset.y <= 0.5;
        if (top !== listAtTop) setListAtTop(top);
      }}
      contentContainerStyle={{ paddingBottom: bottomInset + 24 }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      <Animated.View entering={FadeIn.duration(motion.duration.fast)}>
        {children}
      </Animated.View>
    </ScrollView>
  );
  return (
    <Animated.View
      style={[
        {
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: -GIVE,
          height: full + GIVE,
          backgroundColor: c.surface,
          borderTopLeftRadius: 26,
          borderTopRightRadius: 26,
        },
        shadow('sheet', dark),
        a,
      ]}
    >
      <GestureDetector gesture={pan}>
        <View>
          <View
            accessible
            accessibilityRole="adjustable"
            accessibilityLabel={label}
            accessibilityHint="Swipe up or down to make the panel larger or smaller"
            aria-valuemin={0}
            aria-valuemax={snaps.length - 1}
            aria-valuenow={index}
            aria-valuetext={
              index === 0 ? 'Small' : atTop ? 'Full height' : 'Half height'
            }
            accessibilityActions={[
              { name: 'increment', label: 'Larger' },
              { name: 'decrement', label: 'Smaller' },
            ]}
            onAccessibilityAction={(e) =>
              move(e.nativeEvent.actionName === 'increment' ? 1 : -1)
            }
            // Keyboards (web): arrow keys do what a drag does.
            {...(Platform.OS === 'web'
              ? {
                  tabIndex: 0 as const,
                  onKeyDown: (e: { key: string; preventDefault(): void }) => {
                    const by =
                      e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
                    if (!by) return;
                    e.preventDefault();
                    move(by);
                  },
                }
              : null)}
            style={{ alignItems: 'center', paddingTop: 8, paddingBottom: 8 }}
          >
            <View
              style={{
                width: 38,
                height: 5,
                borderRadius: 3,
                backgroundColor: c.lineStrong,
              }}
            />
          </View>
          {header}
        </View>
      </GestureDetector>
      <GestureDetector gesture={bodyPan}>
        {/* Only the part of the sheet that can show takes the list's height. */}
        <View style={{ flex: 1, marginBottom: GIVE + full - snaps.at(-1)! }}>
          {body}
        </View>
      </GestureDetector>
    </Animated.View>
  );
}
