import type { FeatureCollection } from 'geojson';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  StyleSheet,
  TurboModuleRegistry,
  type NativeSyntheticEvent,
  useWindowDimensions,
  View,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import type * as MapLibre from '@maplibre/maplibre-react-native';
import {
  BLOCKS_BEFORE,
  blocksLayer,
  buildMapStyle,
  CameraRig,
  drawnAlong,
  dynamicLayers,
  endpointData,
  fromLngLat,
  gestureLeaves,
  markerData,
  metresPerPixel,
  RoomMotion,
  routeData,
  samePose,
  toLngLat,
  userData,
  type CameraPose,
  type Scene,
} from '@turn/map-scene';
import { apiBase } from '../lib/api';
import { CATEGORY_IMAGES } from './category-images';
import {
  cameraMove,
  DOT_TAP_PX,
  easeOut,
  followDot,
  followPadding,
  isTurned,
  MAX_ZOOM,
  overview,
  overviewTilt,
  PICK_NEAR_LAYERS,
  PICK_PX,
  PICK_ROOM_LAYERS,
  pickPlace,
  ROUTE_DRAW_MS,
  sameDotFrame,
  wantedView,
  type CameraMove,
  type DotFrame,
  type Map3DProps,
} from './map3d-shared';
import { VenueMap } from './VenueMap';

/**
 * Builds made before MapLibre was added do not contain its native code: they keep the SVG map
 * (feature-detected, so one JavaScript bundle serves old and new builds).
 */
const ML: typeof MapLibre | null =
  TurboModuleRegistry.get('MLRNMapViewModule') != null
    ? // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require('@maplibre/maplibre-react-native') as typeof MapLibre)
    : null;
export const mapEngine: 'maplibre' | 'svg' = ML ? 'maplibre' : 'svg';

export const VenueMap3D = memo(function VenueMap3D(props: Map3DProps) {
  if (!ML) {
    // The flat map ignores the 3D-only props; leaving them out keeps it from re-rendering when
    // they change (the open rooms follow the dot, the follow camera follows progress).
    const {
      /* eslint-disable @typescript-eslint/no-unused-vars */
      georef,
      openRooms,
      selectionStyle,
      followCamera,
      flat,
      overviewBearing,
      reduceMotion,
      /* eslint-enable @typescript-eslint/no-unused-vars */
      ...svg
    } = props;
    return <VenueMap {...svg} />;
  }
  return <NativeMap {...props} ml={ML} />;
});

function NativeMap(props: Map3DProps & { ml: typeof MapLibre }) {
  const { Map, Camera, GeoJSONSource, Layer, Images } = props.ml;
  const g = props.georef;
  const map = useRef<MapLibre.MapRef>(null);
  const camera = useRef<MapLibre.CameraRef>(null);
  const latest = useRef(props);
  latest.current = props;
  const window = useWindowDimensions();
  const size = useRef({ width: window.width, height: window.height });
  /** Where the camera is, as last heard from the map or set by us. */
  const view = useRef<CameraPose | null>(null);
  const following = useRef(false);
  const rig = useRef(new CameraRig()).current;
  /** The person has a hand on the map: the camera waits until they are done. */
  const hand = useRef({ down: false, moved: false, moving: false, last: 0 });
  const dot = useRef<{ x: number; y: number } | null>(null);
  // What changes at frame rate (the dot, the route's end under it, rooms on the move) goes to its
  // own small source component, so only that source re-renders: as this component's state it made
  // the whole map, with every source and layer, re-render about sixty times a second.
  const feeds = useRef<Record<
    'user' | 'route' | 'blocks' | 'selection',
    Feed
  > | null>(null);
  const rooms = useRef<RoomMotion | null>(null);
  rooms.current ??= new RoomMotion(props.scene);
  feeds.current ??= {
    user: new Feed(userData(props.user, g)),
    route: new Feed(routeData(props.route, props.walked ?? 0, g)),
    blocks: new Feed(rooms.current.blocks(g)),
    selection: new Feed(rooms.current.selection(g)),
  };
  const feed = feeds.current;
  const glyphs = `${apiBase() ?? 'http://localhost:8090'}/map/glyphs/{fontstack}/{range}.pbf`;
  const style = useMemo(
    // The room blocks change as rooms open, so they are a source of their own (below).
    () =>
      buildMapStyle(props.scene, { georef: g, glyphs, dynamicBlocks: true }),
    [props.scene, g, glyphs],
  );
  const blockLayer = useMemo(() => blocksLayer(), []);
  const layers = useMemo(
    () => dynamicLayers(props.scene.palette),
    [props.scene],
  );
  const bySource = useCallback(
    (id: string) =>
      [...layers.under, ...layers.over].filter(
        (l) => 'source' in l && l.source === id,
      ),
    [layers],
  );
  const userLayers = useMemo(() => bySource('user'), [bySource]);
  const routeLayers = useMemo(() => bySource('route'), [bySource]);
  const selectionLayers = useMemo(() => bySource('selection'), [bySource]);
  const blockLayers = useMemo(() => [blockLayer], [blockLayer]);
  const padding = () => ({
    top: latest.current.insets.top,
    bottom: latest.current.insets.bottom,
    left: 0,
    right: 0,
  });
  const go = (move: CameraMove | null) => {
    if (!move) return;
    const { center, milliseconds, ...rest } = move;
    const stop = {
      ...rest,
      padding: padding(),
      duration: milliseconds,
      ...(milliseconds > 0 ? { easing: 'ease' as const } : {}),
    };
    void camera.current
      ?.setStop(center ? { ...stop, center: toLngLat(center, g) } : stop)
      .catch(() => undefined);
  };
  const first = useMemo(() => overview(props, size.current), []);

  // Rooms rise and open over a few frames.
  const roomFrame = useRef<number | null>(null);
  const shownScene = useRef<Scene | null>(null);
  const openKey = (props.openRooms ?? []).join('|');
  const selectedRoom = props.selectedPlace?.roomId ?? null;
  useEffect(() => {
    const p = latest.current;
    const motion = rooms.current!;
    const fresh = shownScene.current !== p.scene;
    shownScene.current = p.scene;
    motion.setScene(p.scene);
    motion.aim(
      {
        open: p.openRooms ?? [],
        selected: selectedRoom,
        style: p.selectionStyle ?? 'lift',
      },
      fresh || p.reduceMotion,
    );
    const draw = () => {
      feed.blocks.set(motion.blocks(g));
      feed.selection.set(motion.selection(g));
    };
    draw();
    if (roomFrame.current !== null) return;
    let last = performance.now();
    const frame = () => {
      const now = performance.now();
      const moving = motion.step(Math.min(0.05, (now - last) / 1000));
      last = now;
      draw();
      roomFrame.current = moving ? requestAnimationFrame(frame) : null;
    };
    roomFrame.current = requestAnimationFrame(frame);
  }, [props.scene, g, openKey, selectedRoom, props.selectionStyle, feed]);

  // The route draws itself once, from the start towards the destination, when it is first shown.
  const routeFrame = useRef<number | null>(null);
  const routeDrawn = useRef(1);
  const drawnWalk = useRef(0);
  const drawRoute = useCallback(
    () =>
      feed.route.set(
        routeData(
          latest.current.route,
          drawnWalk.current,
          g,
          routeDrawn.current,
        ),
      ),
    [feed, g],
  );
  useEffect(() => {
    if (routeFrame.current !== null) cancelAnimationFrame(routeFrame.current);
    routeFrame.current = null;
    const p = latest.current;
    drawnWalk.current = p.walked ?? 0;
    routeDrawn.current = 1;
    if (p.route && !p.reduceMotion && !(p.walked ?? 0)) {
      const start = performance.now();
      const frame = () => {
        const t = Math.min(1, (performance.now() - start) / ROUTE_DRAW_MS);
        routeDrawn.current = easeOut(t);
        drawRoute();
        routeFrame.current = t < 1 ? requestAnimationFrame(frame) : null;
      };
      routeDrawn.current = 0;
      routeFrame.current = requestAnimationFrame(frame);
    }
    drawRoute();
  }, [props.route, drawRoute]);
  useEffect(() => {
    // With a live dot the line ends under the dot itself, frame by frame (below).
    if (latest.current.liveDot && latest.current.liveVisible) return;
    drawnWalk.current = props.walked ?? 0;
    drawRoute();
  }, [props.walked, props.liveVisible, drawRoute]);
  useEffect(
    () => () => {
      if (roomFrame.current !== null) cancelAnimationFrame(roomFrame.current);
      if (routeFrame.current !== null) cancelAnimationFrame(routeFrame.current);
    },
    [],
  );
  const endpoints = useMemo(
    () =>
      endpointData(
        props.routeStart ?? null,
        props.route?.length ? props.route[props.route.length - 1]! : null,
        g,
      ),
    [props.routeStart, props.route, g],
  );
  const markers = useMemo(
    () => markerData(props.markers ?? [], g),
    [props.markers, g],
  );
  // A static dot (tap, marker) when there is no live one.
  useEffect(() => {
    if (!props.liveDot || !props.liveVisible)
      feed.user.set(userData(props.user, g));
  }, [props.user, props.liveDot, props.liveVisible, g, feed]);

  /** The person let go: follow on at their zoom, or let them look around. */
  const handOff = (leaves: boolean) => {
    hand.current.moved = false;
    if (leaves) {
      following.current = false;
      latest.current.onGesture?.(
        isTurned(view.current?.bearing ?? 0, latest.current),
      );
    } else if (view.current) {
      rig.engage(view.current);
      rig.holdZoom(view.current.zoom);
    }
  };
  /** Where the walker was when the camera last followed: walking on during a pinch is not a drag. */
  const followed = useRef<{ x: number; y: number } | null>(null);
  /** Pixels a hand moved the map away from the walker. */
  const drift = () => {
    const v = view.current;
    const d = followed.current;
    if (!v || !d) return 0;
    return Math.hypot(v.x - d.x, v.y - d.y) / metresPerPixel(v.zoom, g.lat);
  };

  // The live dot is drawn on every frame, and the camera with it: both move by the same time step,
  // so the dot keeps its place on the screen instead of shivering against the map.
  useEffect(() => {
    const live = props.liveDot;
    if (!live || !props.liveVisible) {
      dot.current = null;
      return;
    }
    let lastFrame = performance.now();
    let shown: DotFrame | null = null;
    let lastPose: CameraPose | null = null;
    return followDot(live, (f) => {
      const now = performance.now();
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      dot.current = f;
      if (!sameDotFrame(f, shown)) {
        shown = f;
        feed.user.set(userData(f, g));
        const p = latest.current;
        if (f && p.route && routeDrawn.current >= 1) {
          const along = drawnAlong(p.route, f, p.walked ?? 0);
          if (Math.abs(along - drawnWalk.current) > 0.02) {
            drawnWalk.current = along;
            drawRoute();
          }
        }
      }
      if (!f) return;
      if (!following.current) {
        if (rig.engaged) rig.release();
        lastPose = null;
        return;
      }
      const h = hand.current;
      if (h.down || h.moving) {
        // Lifting a finger is not always reported once the map has taken the gesture over.
        if (h.moving || now - h.last < 1500) return;
        h.down = false;
      }
      if (h.moved) {
        handOff(gestureLeaves(drift()));
        if (!following.current) return;
      }
      const want = wantedView(latest.current, f);
      if (!rig.engaged) {
        const o = overview(latest.current, size.current);
        rig.engage(
          view.current ?? {
            ...o.center,
            bearing: o.bearing,
            pitch: o.pitch,
            zoom: o.zoom,
            top: want.top,
            bottom: want.bottom,
            dotAt: 0.5,
          },
        );
      }
      const next = rig.step(dt, f, want);
      if (samePose(lastPose, next)) return;
      lastPose = next;
      followed.current = { x: f.x, y: f.y };
      view.current = next;
      camera.current?.jumpTo({
        center: toLngLat(next, g),
        bearing: next.bearing,
        pitch: next.pitch,
        zoom: next.zoom,
        padding: followPadding(
          size.current.height,
          { top: next.top, bottom: next.bottom },
          next.dotAt,
        ),
      });
    });
  }, [props.liveDot, props.liveVisible, g, feed, rig, drawRoute]);
  useEffect(() => {
    following.current = !!props.follow && !!props.liveVisible;
    if (!following.current) rig.release();
  }, [props.follow, props.liveVisible, rig]);

  // 2D and 3D, and the sheet taking or giving back part of the map.
  const settled = useRef(false);
  useEffect(() => {
    if (!settled.current) {
      settled.current = true;
      return;
    }
    if (following.current) return;
    go({
      pitch: overviewTilt(latest.current),
      milliseconds: latest.current.reduceMotion ? 0 : 420,
    });
  }, [props.flat, props.reduceMotion, props.insets.top, props.insets.bottom]);

  // Camera commands from the screen.
  useEffect(() => {
    const c = props.command;
    if (!c) return;
    if (c.kind === 'zoom' && following.current && rig.engaged) {
      rig.nudgeZoom(c.by);
      return;
    }
    go(
      cameraMove(c, latest.current, size.current, {
        zoom: view.current?.zoom ?? first.zoom,
        bearing: view.current?.bearing ?? first.bearing,
      }),
    );
  }, [props.command?.id]);

  // Changing floors: a breath of plain ground hides the swap, so the map never blinks.
  const veil = useSharedValue(0);
  const veilStyle = useAnimatedStyle(() => ({ opacity: veil.value }));
  const veiled = useRef(props.scene);
  useEffect(() => {
    if (veiled.current === props.scene) return;
    veiled.current = props.scene;
    veil.value = 1;
    veil.value = withDelay(70, withTiming(0, { duration: 260 }));
  }, [props.scene, veil]);

  const onPress = async (
    e: NativeSyntheticEvent<
      MapLibre.PressEvent | MapLibre.PressEventWithFeatures
    >,
  ) => {
    const p = latest.current;
    const { lngLat, point } = e.nativeEvent;
    const at = fromLngLat(lngLat, g);
    const d = dot.current;
    if (p.onDotTap && d && map.current) {
      const s = await map.current.project(toLngLat(d, g));
      if (Math.hypot(s[0] - point[0], s[1] - point[1]) <= DOT_TAP_PX) {
        p.onDotTap();
        return;
      }
    }
    if (p.onMapTap) {
      p.onMapTap(
        at,
        1 / metresPerPixel(view.current?.zoom ?? first.zoom, lngLat[1]),
      );
      return;
    }
    const m = map.current;
    if (!m) return;
    const near = await m.queryRenderedFeatures(
      [
        [point[0] - PICK_PX, point[1] - PICK_PX],
        [point[0] + PICK_PX, point[1] + PICK_PX],
      ],
      { layers: PICK_NEAR_LAYERS },
    );
    const inside = await m.queryRenderedFeatures(point, {
      layers: PICK_ROOM_LAYERS,
    });
    p.onSelect(pickPlace([...near, ...inside]).placeId);
  };

  return (
    <View
      style={StyleSheet.absoluteFill}
      onTouchStart={() => {
        hand.current.down = true;
        hand.current.last = performance.now();
      }}
      onTouchEnd={() => {
        hand.current.down = false;
      }}
      onTouchCancel={() => {
        hand.current.last = performance.now();
      }}
      onLayout={(e) => {
        size.current = {
          width: e.nativeEvent.layout.width,
          height: e.nativeEvent.layout.height,
        };
      }}
    >
      <Map
        ref={map}
        style={StyleSheet.absoluteFill}
        mapStyle={style}
        attribution={false}
        logo={false}
        compass={false}
        scaleBar={false}
        touchPitch
        touchRotate
        onPress={onPress}
        onRegionWillChange={(e) => {
          if (!e.nativeEvent.userInteraction) return;
          hand.current.moved = true;
          hand.current.moving = true;
        }}
        onRegionDidChange={(e) => {
          const n = e.nativeEvent;
          const at = fromLngLat(n.center, g);
          const byHand = hand.current.moving;
          if (following.current && !byHand) return;
          view.current = {
            ...at,
            bearing: n.bearing,
            pitch: n.pitch,
            zoom: n.zoom,
            top: latest.current.insets.top,
            bottom: latest.current.insets.bottom,
            dotAt: 0.5,
          };
          hand.current.moving = false;
          hand.current.down = false;
          if (byHand && !following.current) {
            hand.current.moved = false;
            latest.current.onGesture?.(isTurned(n.bearing, latest.current));
          }
          latest.current.onCenterChange?.(at);
        }}
      >
        <Camera
          ref={camera}
          initialViewState={{
            center: toLngLat(first.center, g),
            zoom: first.zoom,
            padding: padding(),
            bearing: first.bearing,
            pitch: first.pitch,
          }}
          minZoom={Math.max(0, first.zoom - 1.5)}
          maxZoom={MAX_ZOOM}
        />
        <Images images={CATEGORY_IMAGES} />
        <FeedSource
          id="blocks"
          feed={feed.blocks}
          ml={props.ml}
          layers={blockLayers}
          beforeId={BLOCKS_BEFORE}
        />
        <FeedSource
          id="selection"
          feed={feed.selection}
          ml={props.ml}
          layers={selectionLayers}
          beforeId={layers.beforeId}
        />
        <FeedSource
          id="route"
          feed={feed.route}
          ml={props.ml}
          layers={routeLayers}
          beforeId={layers.beforeId}
        />
        <GeoJSONSource id="markers" data={markers}>
          {layers.over
            .filter((l) => 'source' in l && l.source === 'markers')
            .map((l) => (
              <Layer key={l.id} {...(l as unknown as MapLibre.LayerProps)} />
            ))}
        </GeoJSONSource>
        <GeoJSONSource id="endpoints" data={endpoints}>
          {layers.over
            .filter((l) => 'source' in l && l.source === 'endpoints')
            .map((l) => (
              <Layer key={l.id} {...(l as unknown as MapLibre.LayerProps)} />
            ))}
        </GeoJSONSource>
        <FeedSource
          id="user"
          feed={feed.user}
          ml={props.ml}
          layers={userLayers}
        />
      </Map>
      <Animated.View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: props.scene.palette.land },
          veilStyle,
        ]}
      />
    </View>
  );
}

/** A source's latest geometry, outside React state, for the one component that draws it. */
class Feed {
  private listeners = new Set<() => void>();
  constructor(private value: FeatureCollection) {}
  set = (value: FeatureCollection) => {
    this.value = value;
    for (const l of this.listeners) l();
  };
  get = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

/** One changing source with its layers: re-renders alone when its geometry changes. */
const FeedSource = memo(function FeedSource({
  id,
  feed,
  ml,
  layers,
  beforeId,
}: {
  id: string;
  feed: Feed;
  ml: typeof MapLibre;
  layers: ReturnType<typeof dynamicLayers>['over'];
  beforeId?: string;
}) {
  const { GeoJSONSource, Layer } = ml;
  const data = useSyncExternalStore(feed.subscribe, feed.get, feed.get);
  return (
    <GeoJSONSource id={id} data={data}>
      {layers.map((l) => (
        <Layer
          key={l.id}
          {...(l as unknown as MapLibre.LayerProps)}
          {...(beforeId ? { beforeId } : {})}
        />
      ))}
    </GeoJSONSource>
  );
});
