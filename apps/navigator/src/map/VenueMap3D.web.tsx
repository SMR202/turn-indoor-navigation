import 'maplibre-gl/dist/maplibre-gl.css';
import {
  Map as MLMap,
  type GeoJSONSource,
  type MapMouseEvent,
  type MapStyleImageMissingEvent,
  type PaddingOptions,
  setWorkerUrl,
} from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import { memo, useEffect, useMemo, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import {
  CameraRig,
  buildMapStyle,
  categoryImageId,
  composeStyle,
  drawnAlong,
  DESTINATION_PIN_IMAGE,
  endpointData,
  fromLngLat,
  gestureLeaves,
  markerData,
  metresPerPixel,
  MAP_CATEGORIES,
  ROUTE_ARROW_IMAGE,
  routeData,
  RoomMotion,
  samePose,
  toLngLat,
  userData,
  type CameraPose,
  type DynamicSource,
  type Scene,
} from '@turn/map-scene';
import { apiBase } from '../lib/api';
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
  restingDotY,
  ROUTE_DRAW_MS,
  sameDotFrame,
  wantedView,
  type CameraMove,
  type DotFrame,
  type Map3DProps,
} from './map3d-shared';

// The bundler cannot emit MapLibre's worker; a copy is served from public/ (same origin).
if (globalThis.location)
  setWorkerUrl(`${globalThis.location.origin}/maplibre/maplibre-gl-worker.mjs`);

/**
 * Changing floors: the floor being left stays for a moment as a picture and fades over the new one,
 * so the eye can compare the two instead of seeing the map blink.
 */
function veil(m: MLMap) {
  const from = m.getCanvas();
  const parent = from.parentElement;
  if (!parent) return;
  const copy = document.createElement('canvas');
  copy.width = from.width;
  copy.height = from.height;
  copy.setAttribute('aria-hidden', 'true');
  copy.style.cssText =
    'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;transition:opacity 260ms cubic-bezier(0.2,0,0,1)';
  // The GPU canvas can only be read in the same task that drew it.
  m.redraw();
  copy.getContext('2d')?.drawImage(from, 0, 0);
  parent.appendChild(copy);
  setTimeout(() => {
    copy.style.opacity = '0';
    setTimeout(() => copy.remove(), 300);
  }, 60);
}

/** Where map labels and icons come from: the TURN server, else this web app's own copy. */
function assetBase() {
  return (apiBase() ?? `${globalThis.location?.origin ?? ''}`) + '/map';
}

/**
 * The venue map on the web (TURN Lite, browser preview): MapLibre GL draws the floor on the GPU
 * with extruded walls, collision-free labels and smooth zoom, rotate and tilt (ADR-0013).
 */
export const VenueMap3D = memo(function VenueMap3D(props: Map3DProps) {
  const host = useRef<View>(null);
  const map = useRef<MLMap | null>(null);
  const loaded = useRef(false);
  const latest = useRef(props);
  latest.current = props;
  const dot = useRef<{ x: number; y: number; heading: number | null } | null>(
    null,
  );
  const following = useRef(false);
  const rig = useRef(new CameraRig()).current;
  const rooms = useRef<RoomMotion | null>(null);
  rooms.current ??= new RoomMotion(props.scene);
  /** The person has a hand on the map: the camera waits until they are done. */
  const hand = useRef({ down: false, moved: false, last: -Infinity });
  /** Metres of the route behind the dot, as drawn. */
  const drawnWalk = useRef(0);
  const g = props.georef;
  const base = useMemo(
    () =>
      buildMapStyle(props.scene, {
        georef: g,
        glyphs: `${assetBase()}/glyphs/{fontstack}/{range}.pbf`,
      }),
    [props.scene, g],
  );

  // The style the map shows now (set when the map is created, then on each swap).
  const shownBase = useRef(base);

  const padding = (): PaddingOptions => ({
    top: latest.current.insets.top,
    bottom: latest.current.insets.bottom,
    left: 0,
    right: 0,
  });
  const size = () => {
    const el = map.current?.getContainer();
    return {
      width: el?.clientWidth || 390,
      height: el?.clientHeight || 800,
    };
  };
  const go = (move: CameraMove | null) => {
    const m = map.current;
    if (!m || !move) return;
    m.easeTo({
      ...(move.center ? { center: toLngLat(move.center, g) } : {}),
      ...(move.zoom !== undefined ? { zoom: move.zoom } : {}),
      ...(move.bearing !== undefined ? { bearing: move.bearing } : {}),
      ...(move.pitch !== undefined ? { pitch: move.pitch } : {}),
      padding: padding(),
      duration: move.milliseconds,
      easing: easeOut,
      // Reduced motion is decided by us (`milliseconds` is 0 then).
      essential: true,
    });
  };
  const setData = (id: DynamicSource | 'blocks', data: FeatureCollection) => {
    const m = map.current;
    if (!m || !loaded.current) return;
    (m.getSource(id) as GeoJSONSource | undefined)?.setData(data);
  };

  // Create the map once.
  useEffect(() => {
    const parent = host.current as unknown as HTMLElement | null;
    if (!parent) return;
    // MapLibre's stylesheet makes its container position: relative; give it its own full-size box.
    const el = document.createElement('div');
    el.style.cssText = 'width:100%;height:100%';
    parent.appendChild(el);
    shownBase.current = base;
    const m = new MLMap({
      container: el,
      style: composeStyle(base, props.scene.palette),
      ...(() => {
        const o = overview(props, {
          width: parent.clientWidth || 390,
          height: parent.clientHeight || 800,
        });
        return {
          center: toLngLat(o.center, g),
          zoom: o.zoom,
          bearing: o.bearing,
          pitch: o.pitch,
        };
      })(),
      maxZoom: MAX_ZOOM,
      maxPitch: 68,
      attributionControl: false,
      dragRotate: true,
      pitchWithRotate: true,
      fadeDuration: 150,
    });
    map.current = m;
    // Inspectable while developing, and by the motion checks (scripts/motion-check.cjs).
    if (__DEV__ || '__turnDebug' in globalThis)
      (globalThis as { __turnMap?: MLMap }).__turnMap = m;
    const loading = new Set<string>();
    const loadIcon = (id: string, placeholder: boolean) => {
      if (loading.has(id)) return;
      loading.add(id);
      // Reserve the id at once so repeated misses do not start more downloads.
      if (placeholder && !m.hasImage(id))
        m.addImage(id, { width: 1, height: 1, data: new Uint8Array(4) });
      m.loadImage(`${assetBase()}/icons/${id}.png`)
        .then((img: { data: HTMLImageElement | ImageBitmap }) => {
          if (m.hasImage(id)) m.removeImage(id);
          m.addImage(id, img.data, { pixelRatio: 2 });
        })
        .catch(() => undefined);
    };
    // Fetch the badges before the style asks for them, so they do not pop in late.
    for (const id of [
      ...MAP_CATEGORIES.map(categoryImageId),
      ROUTE_ARROW_IMAGE,
      DESTINATION_PIN_IMAGE,
    ])
      loadIcon(id, false);
    m.on('styleimagemissing', (e: MapStyleImageMissingEvent) => {
      if (!m.hasImage(e.id)) loadIcon(e.id, true);
    });
    m.on('load', () => {
      loaded.current = true;
      const p = latest.current;
      const o = overview(p, size());
      m.jumpTo({
        center: toLngLat(o.center, g),
        zoom: o.zoom,
        bearing: o.bearing,
        pitch: o.pitch,
        padding: padding(),
      });
      m.setMinZoom(Math.max(0, o.zoom - 1.5));
      pushDynamic();
    });
    // While the camera follows the walker, each frame places it, and that would cancel a gesture
    // before it starts: a hand on the map makes the camera wait (below).
    const touch = (e: Event) => {
      hand.current.last = performance.now();
      if (e.type === 'pointerdown') hand.current.down = true;
    };
    const lift = () => {
      if (!hand.current.down) return;
      hand.current.down = false;
      hand.current.last = performance.now();
    };
    el.addEventListener('pointerdown', touch, true);
    el.addEventListener('wheel', touch, { capture: true, passive: true });
    el.addEventListener('keydown', touch, true);
    globalThis.addEventListener('pointerup', lift, true);
    globalThis.addEventListener('pointercancel', lift, true);
    const userMoved = (e: { originalEvent?: unknown }) => {
      if (!e.originalEvent) return;
      hand.current.last = performance.now();
      hand.current.moved = true;
      if (!following.current)
        latest.current.onGesture?.(isTurned(m.getBearing(), latest.current));
    };
    m.on('dragstart', userMoved);
    m.on('rotatestart', userMoved);
    m.on('rotateend', userMoved);
    m.on('pitchstart', userMoved);
    m.on('zoomstart', userMoved);
    m.on('moveend', () => {
      const c = m.getCenter();
      latest.current.onCenterChange?.(fromLngLat([c.lng, c.lat], g));
    });
    m.on('click', (e: MapMouseEvent) => {
      const p = latest.current;
      const at = fromLngLat([e.lngLat.lng, e.lngLat.lat], g);
      const d = dot.current;
      if (p.onDotTap && d) {
        const s = m.project(toLngLat(d, g));
        if (Math.hypot(s.x - e.point.x, s.y - e.point.y) <= DOT_TAP_PX) {
          p.onDotTap();
          return;
        }
      }
      if (p.onMapTap) {
        const mpp = metresPerPixel(m.getZoom(), e.lngLat.lat);
        p.onMapTap(at, 1 / mpp);
        return;
      }
      const box: [[number, number], [number, number]] = [
        [e.point.x - PICK_PX, e.point.y - PICK_PX],
        [e.point.x + PICK_PX, e.point.y + PICK_PX],
      ];
      const hits = m.queryRenderedFeatures(box, {
        layers: PICK_NEAR_LAYERS,
      });
      const inside = m.queryRenderedFeatures(e.point, {
        layers: PICK_ROOM_LAYERS,
      });
      p.onSelect(pickPlace([...hits, ...inside]).placeId);
    });
    m.getCanvas().style.cursor = 'default';
    m.on('mousemove', ['place-icons', 'blocks', 'room-fill'], () => {
      m.getCanvas().style.cursor = 'pointer';
    });
    m.on('mouseleave', ['place-icons', 'blocks', 'room-fill'], () => {
      m.getCanvas().style.cursor = 'default';
    });
    return () => {
      loaded.current = false;
      globalThis.removeEventListener('pointerup', lift, true);
      globalThis.removeEventListener('pointercancel', lift, true);
      m.remove();
      el.remove();
      map.current = null;
    };
    // The map is created once; later changes are applied by the effects below.
  }, []);

  // A new floor or venue: swap the style (MapLibre diffs it) once the map has its first style.
  useEffect(() => {
    const m = map.current;
    if (!m || shownBase.current === base) return;
    const swap = () => {
      shownBase.current = base;
      if (!latest.current.reduceMotion) veil(m);
      m.setStyle(composeStyle(base, latest.current.scene.palette));
      m.once('styledata', () => pushDynamic());
    };
    if (loaded.current) swap();
    else m.once('load', swap);
  }, [base]);

  function pushDynamic() {
    const p = latest.current;
    rooms.current!.setScene(p.scene);
    aimRooms();
    drawRoute();
    setData(
      'endpoints',
      endpointData(
        p.routeStart ?? null,
        p.route?.length ? p.route[p.route.length - 1]! : null,
        g,
      ),
    );
    setData(
      'markers',
      markerData(
        (p.markers ?? []).map((m) => ({ ...m, text: m.text })),
        g,
      ),
    );
    if (!p.liveDot || !p.liveVisible) setData('user', userData(p.user, g));
  }
  useEffect(pushDynamic, [
    props.selectedPlace,
    props.routeStart,
    props.markers,
    props.user,
    props.liveVisible,
    props.scene,
    props.openRooms?.join('|'),
    props.selectionStyle,
  ]);

  // Rooms rise and open over a few frames.
  const roomFrame = useRef<number | null>(null);
  const shownScene = useRef<Scene | null>(null);
  function aimRooms() {
    const p = latest.current;
    const motion = rooms.current!;
    // A floor that has just appeared shows its rooms as they are.
    const fresh = shownScene.current !== p.scene;
    shownScene.current = p.scene;
    motion.aim(
      {
        open: p.openRooms ?? [],
        selected: p.selectedPlace?.roomId ?? null,
        style: p.selectionStyle ?? 'lift',
      },
      fresh || p.reduceMotion,
    );
    const draw = () => {
      setData('blocks', motion.blocks(g));
      setData('selection', motion.selection(g));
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
  }

  // The route draws itself once, from the start towards the destination, when it is first shown.
  const routeFrame = useRef<number | null>(null);
  const routeDrawn = useRef(1);
  function drawRoute() {
    const p = latest.current;
    setData(
      'route',
      routeData(p.route, drawnWalk.current, g, routeDrawn.current),
    );
  }
  useEffect(() => {
    if (routeFrame.current !== null) cancelAnimationFrame(routeFrame.current);
    routeFrame.current = null;
    drawnWalk.current = props.walked ?? 0;
    routeDrawn.current = 1;
    if (props.route && !props.reduceMotion && !(props.walked ?? 0)) {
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
  }, [props.route]);
  useEffect(() => {
    // With a live dot the line ends under the dot itself, frame by frame (below).
    if (latest.current.liveDot && latest.current.liveVisible) return;
    drawnWalk.current = props.walked ?? 0;
    drawRoute();
  }, [props.walked, props.liveVisible]);
  useEffect(
    () => () => {
      if (roomFrame.current !== null) cancelAnimationFrame(roomFrame.current);
      if (routeFrame.current !== null) cancelAnimationFrame(routeFrame.current);
    },
    [],
  );

  // The sheet took or gave back part of the map: what was in the middle glides to the new middle.
  useEffect(() => {
    const m = map.current;
    if (!m || !loaded.current || following.current) return;
    m.easeTo({
      padding: padding(),
      duration: latest.current.reduceMotion ? 0 : 380,
      easing: easeOut,
      essential: true,
    });
  }, [props.insets.top, props.insets.bottom]);

  // The live dot: interpolated every frame; the camera follows it heading-up when asked.
  useEffect(() => {
    const live = props.liveDot;
    if (!live || !props.liveVisible) {
      dot.current = null;
      return;
    }
    let lastFrame = performance.now();
    let shown: DotFrame | null = null;
    let lastPose: CameraPose | null = null;
    let followed: { x: number; y: number } | null = null;
    const pose = (m: MLMap): CameraPose => {
      const c = m.getCenter();
      const pad = m.getPadding();
      return {
        ...fromLngLat([c.lng, c.lat], g),
        bearing: m.getBearing(),
        pitch: m.getPitch(),
        zoom: m.getZoom(),
        top: pad.top ?? 0,
        bottom: pad.bottom ?? 0,
        dotAt: 0.5,
      };
    };
    const stop = followDot(live, (f) => {
      const m = map.current;
      dot.current = f ? { x: f.x, y: f.y, heading: f.heading } : null;
      const now = performance.now();
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      if (!sameDotFrame(f, shown)) {
        shown = f;
        setData('user', userData(f, g));
        const p = latest.current;
        if (f && p.route && routeDrawn.current >= 1) {
          const along = drawnAlong(p.route, f, p.walked ?? 0);
          if (Math.abs(along - drawnWalk.current) > 0.01) {
            drawnWalk.current = along;
            drawRoute();
          }
        }
      }
      if (!m || !loaded.current || !f) return;
      const wasFollowing = rig.engaged;
      if (!following.current) {
        if (wasFollowing) rig.release();
        lastPose = null;
        return;
      }
      const want = wantedView(latest.current, f);
      const h = hand.current;
      // A zoom the rig did not make is the person's, even when its first event was already handled.
      if (
        lastPose &&
        Math.abs(m.getZoom() - Math.min(lastPose.zoom, m.getMaxZoom())) > 0.01
      )
        h.moved = true;
      if (h.down || now - h.last < 140 || (h.moved && m.isMoving())) {
        // Their turn. Dragging the walker out of view is a goodbye; a pinch is not.
        // Measured from where the walker was when the hand took over: walking on is not a drag.
        const s = m.project(toLngLat(followed ?? f, g));
        const el = m.getContainer();
        const off = Math.hypot(
          s.x - el.clientWidth / 2,
          s.y - restingDotY(el.clientHeight, want),
        );
        if (h.moved && lastPose && gestureLeaves(off)) {
          following.current = false;
          latest.current.onGesture?.(isTurned(m.getBearing(), latest.current));
        }
        return;
      }
      if (h.moved) {
        h.moved = false;
        rig.engage(pose(m));
        rig.holdZoom(m.getZoom());
      } else if (!wasFollowing) rig.engage(pose(m));
      const next = rig.step(dt, f, want);
      if (samePose(lastPose, next)) return;
      lastPose = next;
      followed = { x: f.x, y: f.y };
      m.jumpTo({
        center: toLngLat(next, g),
        bearing: next.bearing,
        pitch: next.pitch,
        zoom: next.zoom,
        padding: followPadding(
          m.getContainer().clientHeight,
          { top: next.top, bottom: next.bottom },
          next.dotAt,
        ),
      });
    });
    return stop;
  }, [props.liveDot, props.liveVisible, g]);

  // Zooming while followed happens around the walker, not around the fingers.
  useEffect(() => {
    const m = map.current;
    following.current = !!props.follow && !!props.liveVisible;
    if (!following.current) rig.release();
    hand.current.moved = false;
    if (!m) return;
    const around = following.current ? { around: 'center' as const } : true;
    m.scrollZoom.disable();
    m.scrollZoom.enable(around);
    // Re-arming the pinch would drop the fingers that have just taken the map over.
    if (!hand.current.down) {
      m.touchZoomRotate.disable();
      m.touchZoomRotate.enable(around);
    }
  }, [props.follow, props.liveVisible]);

  useEffect(() => {
    const m = map.current;
    if (!m || !loaded.current || following.current) return;
    m.easeTo({
      pitch: overviewTilt(latest.current),
      duration: latest.current.reduceMotion ? 0 : 420,
      easing: easeOut,
      essential: true,
    });
  }, [props.flat, props.reduceMotion]);

  // Camera commands from the screen.
  useEffect(() => {
    const m = map.current;
    const c = props.command;
    if (!m || !c) return;
    const run = () => {
      if (c.kind === 'zoom' && following.current && rig.engaged) {
        rig.nudgeZoom(c.by);
        return;
      }
      go(
        cameraMove(c, latest.current, size(), {
          zoom: m.getZoom(),
          bearing: m.getBearing(),
        }),
      );
    };
    if (loaded.current) run();
    else m.once('load', run);
  }, [props.command?.id]);

  return <View ref={host} style={StyleSheet.absoluteFill} />;
});

/** The web always has MapLibre GL. */
export const mapEngine = 'maplibre' as const;
