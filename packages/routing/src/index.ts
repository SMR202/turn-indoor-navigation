import type { Route } from '@turn/contracts';
import type { VenuePackage } from '@turn/venue-model';
import { Graph, alg } from '@dagrejs/graphlib';
export { RouteGuidance, initialRouteHeading, type Guidance } from './guidance';

export type RouteResult =
  | { status: 'ok'; route: Route }
  | { status: 'unreachable' | 'invalid-endpoint' };

type Routable = {
  nodes: Map<string, VenuePackage['nodes'][number]>;
  graph: Graph;
};
/**
 * The walk graph of a venue, built once per package object and step-free setting: a building has
 * hundreds of edges, and lists and live guidance ask for many routes from the same package.
 * Packages are treated as immutable (a changed map is a new object).
 */
const graphs = new WeakMap<VenuePackage, Map<boolean, Routable>>();
function routable(venue: VenuePackage, stepFree: boolean): Routable {
  let byMode = graphs.get(venue);
  if (!byMode) graphs.set(venue, (byMode = new Map()));
  const known = byMode.get(stepFree);
  if (known) return known;
  const graph = new Graph({ directed: true, multigraph: true });
  for (const node of venue.nodes) graph.setNode(node.id);
  for (const edge of venue.edges) {
    if (stepFree && !edge.stepFree) continue;
    graph.setEdge(edge.from, edge.to, edge.distanceMetres, edge.id);
    if (edge.bidirectional)
      graph.setEdge(edge.to, edge.from, edge.distanceMetres, edge.id);
  }
  const made = {
    nodes: new Map(venue.nodes.map((node) => [node.id, node])),
    graph,
  };
  byMode.set(stepFree, made);
  return made;
}
function shortestPaths(
  { graph }: Routable,
  sourceNodeId: string,
): ReturnType<typeof alg.dijkstra> {
  return alg.dijkstra(
    graph,
    sourceNodeId,
    (edge) => graph.edge(edge) as number,
  );
}

/**
 * Routing cost (metres-equivalent, stairs and lifts included) from one node to every node it can
 * reach: one shortest-path run for a whole list of places, instead of one route per place.
 */
export function distancesFrom(
  venue: VenuePackage,
  sourceNodeId: string,
  options: { stepFree?: boolean } = {},
): Map<string, number> {
  const r = routable(venue, options.stepFree ?? false);
  const out = new Map<string, number>();
  if (!r.nodes.has(sourceNodeId)) return out;
  const paths = shortestPaths(r, sourceNodeId);
  for (const [id, p] of Object.entries(paths))
    if (Number.isFinite(p.distance)) out.set(id, p.distance);
  return out;
}

/** Graphlib shortest paths behind TURN contracts. Call with a validated VenuePackage. */
export function calculateRoute(
  venue: VenuePackage,
  sourceNodeId: string,
  destinationNodeId: string,
  options: { stepFree?: boolean } = {},
): RouteResult {
  const r = routable(venue, options.stepFree ?? false);
  const nodes = r.nodes;
  if (!nodes.has(sourceNodeId) || !nodes.has(destinationNodeId))
    return { status: 'invalid-endpoint' };
  const paths = shortestPaths(r, sourceNodeId);
  const distanceMetres = paths[destinationNodeId]!.distance;
  if (!Number.isFinite(distanceMetres)) return { status: 'unreachable' };
  const nodeIds = [destinationNodeId];
  while (nodeIds[0] !== sourceNodeId) {
    const parent = paths[nodeIds[0]!]!.predecessor;
    if (!parent) return { status: 'unreachable' };
    nodeIds.unshift(parent);
  }
  const geometry = nodeIds.map((id) => {
    const node = nodes.get(id)!;
    return { x: node.x, y: node.y, floorId: node.floorId };
  });
  return {
    status: 'ok',
    route: {
      schemaVersion: 1,
      venueId: venue.venueId,
      venueRevision: venue.revision,
      sourceNodeId,
      destinationNodeId,
      stepFree: options.stepFree ?? false,
      distanceMetres,
      nodeIds,
      geometry,
      instructions: nodeIds.flatMap<Route['instructions'][number]>(
        (nodeId, index) => {
          const floorId = nodes.get(nodeId)!.floorId;
          const transition =
            index > 0 && geometry[index - 1]!.floorId !== floorId;
          const instruction: Route['instructions'][number] = {
            nodeId,
            floorId,
            kind: transition
              ? 'floor-transition'
              : index === nodeIds.length - 1
                ? 'arrive'
                : index === 0
                  ? 'depart'
                  : 'continue',
            text: transition
              ? `Continue to ${venue.floors.find((floor) => floor.id === floorId)!.label}`
              : index === nodeIds.length - 1
                ? 'Arrive at your destination'
                : index === 0
                  ? 'Start at the selected location'
                  : 'Continue along the highlighted route',
          };
          return transition && index === nodeIds.length - 1
            ? [
                instruction,
                {
                  nodeId,
                  floorId,
                  kind: 'arrive',
                  text: 'Arrive at your destination',
                },
              ]
            : [instruction];
        },
      ),
    },
  };
}
