import type { Feature, FeatureCollection } from 'geojson';
import type { Georeference } from './geo';
import { blockData, liftData, selectionData } from './maplibre';
import type { Scene } from './scene';
import { springAtRest, stepSpring, type Spring } from './spring';

const OMEGA = 14;
/** Above this many rooms, opening and closing is shown at once: the map stays quick. */
const MAX_ANIMATED = 220;

export type RoomTargets = {
  /** Rooms that show their floor. */
  open: string[];
  selected: string | null;
  style: 'lift' | 'floor';
};

/**
 * Rooms rise when picked and sink open when the walker or the route enters them, so it stays clear
 * which room changed and into what. Holds how far each room has got; renderers ask for the two
 * collections to draw and step it until it rests. Re-aiming half way keeps the speed.
 */
export class RoomMotion {
  private stand = new Map<string, Spring>();
  private lift = new Map<string, Spring>();
  private targets: RoomTargets = { open: [], selected: null, style: 'lift' };
  private scene: Scene;
  constructor(scene: Scene) {
    this.scene = scene;
  }
  /** Another floor: nothing carries over. */
  setScene(scene: Scene) {
    if (scene === this.scene) return;
    this.scene = scene;
    this.stand.clear();
    this.lift.clear();
  }
  private opened() {
    const t = this.targets;
    return new Set(
      t.style === 'floor' && t.selected ? [...t.open, t.selected] : t.open,
    );
  }
  private risen() {
    const t = this.targets;
    const room =
      t.style === 'lift' && t.selected
        ? this.scene.rooms.find((r) => r.id === t.selected)
        : undefined;
    return room?.block ? room.id : null;
  }
  /** What the map should show; `instant` (reduced motion, a new floor) goes there at once. */
  aim(targets: RoomTargets, instant = false) {
    this.targets = targets;
    const open = this.opened();
    const up = this.risen();
    for (const id of open)
      if (!this.stand.has(id)) this.stand.set(id, { value: 1, velocity: 0 });
    if (up && !this.lift.has(up)) this.lift.set(up, { value: 0, velocity: 0 });
    if (instant || this.scene.rooms.length > MAX_ANIMATED) this.settle();
  }
  private settle() {
    const open = this.opened();
    const up = this.risen();
    this.stand = new Map(
      [...open].map((id) => [id, { value: 0, velocity: 0 }]),
    );
    this.lift = new Map(up ? [[up, { value: 1, velocity: 0 }]] : []);
  }
  /** One frame; false once every room rests. */
  step(dtSeconds: number): boolean {
    const open = this.opened();
    const up = this.risen();
    let moving = false;
    const run = (
      all: Map<string, Spring>,
      want: (id: string) => number,
      rest: number,
    ) => {
      for (const [id, s] of all) {
        const target = want(id);
        if (springAtRest(s, target, 0.004)) {
          if (target === rest) all.delete(id);
          else all.set(id, { value: target, velocity: 0 });
          continue;
        }
        moving = true;
        all.set(id, stepSpring(s, target, OMEGA, dtSeconds));
      }
    };
    run(this.stand, (id) => (open.has(id) ? 0 : 1), 1);
    run(this.lift, (id) => (id === up ? 1 : 0), 0);
    return moving;
  }
  blocks(g: Georeference): FeatureCollection {
    const heights = new Map<string, number>();
    for (const [id, s] of this.stand)
      heights.set(id, Math.max(0, Math.min(1, s.value)));
    // A rising room is drawn by the selection layer instead.
    for (const id of this.lift.keys()) heights.set(id, 0);
    return blockData(this.scene, g, [], null, heights);
  }
  selection(g: Georeference): FeatureCollection {
    const t = this.targets;
    const flat =
      this.risen() === null
        ? selectionData(this.scene, t.selected, g, 'floor').features
        : [];
    const lifts = new Map(
      [...this.lift].map(([id, s]) => [id, Math.max(0, Math.min(1, s.value))]),
    );
    const features: Feature[] = [...flat, ...liftData(this.scene, g, lifts)];
    return { type: 'FeatureCollection', features };
  }
}
