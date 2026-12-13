import type { Route } from '@turn/contracts';
import type { VenuePackage } from '@turn/venue-model';
import { Graph, alg } from '@dagrejs/graphlib';
export { RouteGuidance, initialRouteHeading, type Guidance } from './guidance';

export type RouteResult =
  | { status: 'ok'; route: Route }
  | { status: 'unreachable' | 'invalid-endpoint' };

type Built = {
  nodes: VenuePackage['nodes'];
  edges: VenuePackage['edges'];
  nodeCount: number;
  edgeCount: number;
  byId: Map<string, VenuePackage['nodes'][number]>;
  graphs: { all?: Graph; stepFree?: Graph };
};
/**
 * One routing graph per venue package (and per step-free choice), built on first use. Screens ask
 * for many routes from the same package (a distance for every place in the list, the journey, every
 * re-route); building the graph again for each one was most of their cost.
 */
const built = new WeakMap<VenuePackage, Built>();
function prepared(venue: VenuePackage): Built {
  const b = built.get(venue);
  // A package edited in place (arrays swapped or grown) gets a fresh graph.
  if (
    b &&
    b.nodes === venue.nodes &&
    b.edges === venue.edges &&
    b.nodeCount === venue.nodes.length &&
    b.edgeCount === venue.edges.length
  )
    return b;
  const fresh: Built = {
    nodes: venue.nodes,
    edges: venue.edges,
    nodeCount: venue.nodes.length,
    edgeCount: venue.edges.length,
    byId: new Map(venue.nodes.map((node) => [node.id, node])),
    graphs: {},
  };
  built.set(venue, fresh);
  return fresh;
}
function graphFor(venue: VenuePackage, stepFree: boolean) {
  const b = prepared(venue);
  const key = stepFree ? 'stepFree' : 'all';
  const cached = b.graphs[key];
  if (cached) return cached;
  const graph = new Graph({ directed: true, multigraph: true });
  for (const node of venue.nodes) graph.setNode(node.id);
  for (const edge of venue.edges) {
    if (stepFree && !edge.stepFree) continue;
    graph.setEdge(edge.from, edge.to, edge.distanceMetres, edge.id);
    if (edge.bidirectional)
      graph.setEdge(edge.to, edge.from, edge.distanceMetres, edge.id);
  }
  b.graphs[key] = graph;
  return graph;
}
function shortestFrom(
  venue: VenuePackage,
  sourceNodeId: string,
  stepFree: boolean,
) {
  const graph = graphFor(venue, stepFree);
  return alg.dijkstra(
    graph,
    sourceNodeId,
    (edge) => graph.edge(edge) as number,
  );
}

/**
 * Walking distance (metres) from one node to every node it can reach, from a single shortest-path
 * search: use this instead of one `calculateRoute` per destination when only distances are needed.
 */
export function routeDistances(
  venue: VenuePackage,
  sourceNodeId: string,
  options: { stepFree?: boolean } = {},
): Map<string, number> {
  const out = new Map<string, number>();
  if (!prepared(venue).byId.has(sourceNodeId)) return out;
  const paths = shortestFrom(venue, sourceNodeId, options.stepFree ?? false);
  for (const [id, path] of Object.entries(paths))
    if (Number.isFinite(path.distance)) out.set(id, path.distance);
  return out;
}

/** Graphlib shortest paths behind TURN contracts. Call with a validated VenuePackage. */
export function calculateRoute(
  venue: VenuePackage,
  sourceNodeId: string,
  destinationNodeId: string,
  options: { stepFree?: boolean } = {},
): RouteResult {
  const nodes = prepared(venue).byId;
  if (!nodes.has(sourceNodeId) || !nodes.has(destinationNodeId))
    return { status: 'invalid-endpoint' };
  const paths = shortestFrom(venue, sourceNodeId, options.stepFree ?? false);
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
