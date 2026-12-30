import { describe, expect, it } from 'vitest';
import { routeSchema } from '@turn/contracts';
import { parseVenuePackage, sampleVenue } from '@turn/venue-model';
import { calculateRoute, routeDistances } from './index';

describe('local routing', () => {
  it('reports floor transition and arrival while honoring stair access', () => {
    const input = structuredClone(sampleVenue);
    input.floors.push({
      ...input.floors[0]!,
      id: 'upper',
      label: 'Upper floor',
      level: 1,
    });
    input.nodes.push({ id: 'up', floorId: 'upper', x: 15, y: 10 });
    input.connectors.push({
      id: 'stairs',
      kind: 'stairs',
      nodeIds: ['junction', 'up'],
    });
    input.edges.push({
      id: 'up-edge',
      from: 'junction',
      to: 'up',
      distanceMetres: 5,
      bidirectional: true,
      stepFree: false,
      connectorId: 'stairs',
    });
    const venue = parseVenuePackage(input);
    const result = calculateRoute(venue, 'entrance', 'up');
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('Expected route');
    expect(result.route.distanceMetres).toBe(17);
    expect(
      result.route.instructions.slice(-2).map((step) => step.kind),
    ).toEqual(['floor-transition', 'arrive']);
    expect(
      calculateRoute(venue, 'entrance', 'up', { stepFree: true }).status,
    ).toBe('unreachable');
  });
  it('finds the expected metric route and conforms to the shared contract', () => {
    const result = calculateRoute(sampleVenue, 'entrance', 'library');
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('Expected route');
    expect(result.route.nodeIds).toEqual(['entrance', 'junction', 'library']);
    expect(result.route.distanceMetres).toBe(19);
    expect(routeSchema.parse(result.route)).toEqual(result.route);
  });
  it('distinguishes missing endpoints from disconnected valid nodes', () => {
    expect(calculateRoute(sampleVenue, 'missing', 'cafe').status).toBe(
      'invalid-endpoint',
    );
    expect(
      calculateRoute({ ...sampleVenue, edges: [] }, 'entrance', 'cafe').status,
    ).toBe('unreachable');
  });
  it('handles same-location arrival and repeatable results', () => {
    const result = calculateRoute(sampleVenue, 'entrance', 'entrance');
    expect(result.status === 'ok' && result.route.distanceMetres).toBe(0);
    expect(result.status === 'ok' && result.route.instructions[0]?.kind).toBe(
      'arrive',
    );
    expect(
      JSON.stringify(calculateRoute(sampleVenue, 'entrance', 'cafe')),
    ).toBe(JSON.stringify(calculateRoute(sampleVenue, 'entrance', 'cafe')));
  });
  it('honors directed edges and step-free filtering', () => {
    const directed = {
      ...sampleVenue,
      edges: sampleVenue.edges.map((edge) => ({
        ...edge,
        bidirectional: false,
      })),
    };
    expect(calculateRoute(directed, 'library', 'entrance').status).toBe(
      'unreachable',
    );
    const restricted = {
      ...sampleVenue,
      edges: sampleVenue.edges.map((edge) => ({ ...edge, stepFree: false })),
    };
    expect(
      calculateRoute(restricted, 'entrance', 'library', { stepFree: true })
        .status,
    ).toBe('unreachable');
    expect(calculateRoute(restricted, 'entrance', 'library').status).toBe('ok');
  });
  it('chooses lower total cost even when a longer direct edge appears first', () => {
    const venue = parseVenuePackage({
      ...sampleVenue,
      edges: [
        {
          id: 'long',
          from: 'entrance',
          to: 'cafe',
          distanceMetres: 30,
          bidirectional: true,
          stepFree: true,
        },
        ...sampleVenue.edges,
      ],
    });
    const result = calculateRoute(venue, 'entrance', 'cafe');
    expect(result.status === 'ok' && result.route.distanceMetres).toBe(24);
  });
  it('gives every reachable distance from one search, matching single routes', () => {
    for (const stepFree of [false, true]) {
      const all = routeDistances(sampleVenue, 'entrance', { stepFree });
      for (const node of sampleVenue.nodes) {
        const r = calculateRoute(sampleVenue, 'entrance', node.id, {
          stepFree,
        });
        if (r.status === 'ok')
          expect(all.get(node.id)).toBeCloseTo(r.route.distanceMetres, 9);
        else expect(all.has(node.id)).toBe(false);
      }
    }
    expect(routeDistances(sampleVenue, 'missing').size).toBe(0);
  });
  it('builds a fresh graph when a package is edited in place', () => {
    const venue = structuredClone(sampleVenue);
    expect(calculateRoute(venue, 'entrance', 'cafe').status).toBe('ok');
    venue.edges = [];
    expect(calculateRoute(venue, 'entrance', 'cafe').status).toBe(
      'unreachable',
    );
  });
});

describe('distances to every place', () => {
  it('match one route per place, normally and step-free, from one shortest-path run', async () => {
    const { demoCentre } = await import('@turn/venue-model');
    const { routeDistances } = await import('./index');
    for (const stepFree of [false, true]) {
      const all = routeDistances(demoCentre, 'entrance', { stepFree });
      for (const poi of demoCentre.pois) {
        const r = calculateRoute(demoCentre, 'entrance', poi.nodeId, {
          stepFree,
        });
        if (r.status === 'ok')
          expect(all.get(poi.nodeId)).toBeCloseTo(r.route.distanceMetres, 6);
        else expect(all.has(poi.nodeId)).toBe(false);
      }
    }
    expect(routeDistances(demoCentre, 'no-such-node').size).toBe(0);
  });
});
