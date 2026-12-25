import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { TrackPaths } from '../src/three/detail/track-paths.js';
import { DECK } from '../src/three/structure/dims.js';
import { deckSide } from '../src/three/structure/sides.js';
import { type Hand, Site } from '../src/three/structure/site.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer } from './junction-layouts.js';

let graph: TrackGraph;
let infoSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
});
afterEach(() => infoSpy.mockRestore());

const newSite = () => new Site(graph, new TrackPaths(graph));

/** A straight segment along x at `y`, from `from` to `to`. */
const straight = (
    from: number,
    to: number,
    y = 0,
    heights: [number, number] = [6, 6],
    backwards = false
) =>
    new Layer(graph, { backwards }).segment(
        [from, y],
        0,
        [to, y],
        0,
        backwards ? [heights[1], heights[0]] : heights
    );

describe('what track stands on', () => {
    const kinds = (n: number, site = newSite()) =>
        site.runs(n).map(({ kind, from, to }) => [kind, from, to] as const);

    it('goes from the ground over an embankment to a viaduct up a ramp', () => {
        const runs = kinds(straight(0, 140, 0, [0, 7]));
        expect(runs.map(([kind]) => kind)).toEqual([
            'ground',
            'embankment',
            'viaduct',
        ]);
        // The height is linear along a straight track: 1 m in 20.
        expect(runs[0]![2]).toBeCloseTo(7, 1);
        expect(runs[1]![1]).toBe(runs[0]![2]);
        expect(runs[1]![2]).toBeCloseTo(29.9, 1);
        expect(runs[2]![2]).toBeCloseTo(140, 6);
    });

    it('is one kind on the level, by the height', () => {
        for (const [height, kind] of [
            [-0.1, 'ground'],
            [0, 'ground'],
            [0.34, 'ground'],
            [0.35, 'embankment'],
            [1.49, 'embankment'],
            [1.5, 'viaduct'],
            [30, 'viaduct'],
        ] as const) {
            const n = straight(0, 50, height * 100, [height, height]);
            expect(kinds(n)).toEqual([[kind, 0, 50]]);
        }
    });

    it('is measured from the terrain', () => {
        const n = straight(0, 100, 0, [5, 5]);
        const site = newSite();
        site.ground = { getHeight: () => 5 };
        expect(kinds(n, site)).toEqual([['ground', 0, 100]]);
        // The board's y points down; the scene's up. Laid at y 0 it is both.
        site.ground = { getHeight: x => (x < 40 ? 4 : 0) };
        const runs = kinds(n, site);
        expect(runs.map(([kind]) => kind)).toEqual(['embankment', 'viaduct']);
        expect(runs[0]![2]).toBeCloseTo(40, 1);
    });

    it('is not chopped up by a bump', () => {
        const n = straight(0, 100, 0, [5, 5]);
        const site = newSite();
        site.ground = { getHeight: x => (x > 40 && x < 46 ? 4 : 0) };
        expect(kinds(n, site)).toEqual([['viaduct', 0, 100]]);
        site.ground = { getHeight: x => (x > 40 && x < 60 ? 4 : 0) };
        expect(kinds(n, site)).toHaveLength(3);
        // A ditch is bridged.
        site.ground = { getHeight: x => (x > 40 && x < 46 ? 2 : 5) };
        expect(kinds(n, site).map(([kind]) => kind)).toEqual([
            'ground',
            'viaduct',
            'ground',
        ]);
    });
});

describe('how far a deck reaches', () => {
    /** The deck's side at `s` of segment `n`, to the left or right. */
    const side = (n: number, s: number, hand: Hand, site = newSite()) => {
        const p = site.path(n).at(s);
        return deckSide(site, n, p, hand, site.deck(n, p));
    };

    it('is its own width with nothing near', () => {
        const n = straight(0, 100);
        for (const hand of [1, -1] as const) {
            const at = side(n, 50, hand);
            expect(at).toMatchObject({ edge: 'open', reach: DECK.half });
            expect(at.top).toBeCloseTo(5.7, 6);
            expect(at.under).toBeCloseTo(3.9, 6);
        }
    });

    it('ends halfway to a track beside it, whichever way that runs', () => {
        for (const backwards of [false, true]) {
            const y = backwards ? 100 : 0;
            const a = straight(0, 100, y);
            const b = straight(0, 100, y + 4, [6, 6], backwards);
            const left = side(a, 50, 1);
            expect(left.edge).toBe('joined');
            expect(left.reach).toBeCloseTo(2, 1);
            expect(side(a, 50, -1).edge).toBe('open');
            expect(side(b, 50, backwards ? 1 : -1).edge).toBe('joined');
            expect(side(b, 50, backwards ? -1 : 1).edge).toBe('open');
        }
    });

    it('fills a narrow gap, but not a wide one', () => {
        const a = straight(0, 100, 0);
        straight(0, 100, 6.4);
        expect(side(a, 50, 1).edge).toBe('joined');
        expect(side(a, 50, 1).reach).toBeCloseTo(3.2, 1);
        const b = straight(0, 100, 100);
        straight(0, 100, 107);
        expect(side(b, 50, 1)).toMatchObject({ edge: 'open', reach: 2.75 });
    });

    it('shares the space with a track at another height alongside', () => {
        const a = straight(0, 100, 0);
        const b = straight(0, 100, 4, [7, 7]);
        expect(side(a, 50, 1)).toMatchObject({ edge: 'open' });
        expect(side(a, 50, 1).reach).toBeCloseTo(2, 3);
        expect(side(b, 50, -1).reach).toBeCloseTo(2, 3);
        // Not so close that its own track is in the way.
        const c = straight(0, 100, 100);
        straight(0, 100, 102, [9, 9]);
        expect(side(c, 50, 1).reach).toBe(DECK.least);
        // As close as branches that have yet to part, they still share one.
        const f = straight(0, 100, 400);
        straight(0, 100, 402, [7, 7]);
        const { edge, reach, top } = side(f, 50, 1);
        expect(edge).toBe('joined');
        expect(reach).toBeCloseTo(1.02, 3);
        expect(top).toBeCloseTo(6.5 - 0.3, 6);
        // It widens again as the other rises, with no step.
        const e = straight(0, 100, 300, [6, 6]);
        straight(0, 100, 304, [6, 16]);
        const site = newSite();
        let last = side(e, 10, 1, site).reach;
        for (let s = 10.5; s <= 100; s += 0.5) {
            const { reach } = side(e, s, 1, site);
            expect(reach).toBeGreaterThanOrEqual(last - 0.001);
            expect(reach).toBeLessThan(last + 0.06);
            last = reach;
        }
        expect(last).toBe(DECK.half);
        // One far above is out of the way.
        const d = straight(0, 100, 200);
        straight(0, 100, 203, [12, 12]);
        expect(side(d, 50, 1).reach).toBe(DECK.half);
    });

    it('is the same beside a track split anywhere', () => {
        const a = straight(0, 100);
        straight(0, 37.3, 4);
        straight(37.3, 100, 4);
        const site = newSite();
        for (let s = 0; s <= 100; s += 0.37) {
            const at = side(a, s, 1, site);
            expect(at.edge).toBe('joined');
            expect(at.reach).toBeCloseTo(2.02, 2);
        }
    });

    it('starts from nothing between the branches of a turnout', () => {
        const layer = new Layer(graph);
        const stem = layer.segment([-50, 0], 0, [0, 0], 0, [6, 6]);
        const main = layer.segment([0, 0], 0, [80, 0], 0, [6, 6]);
        // R200 to the left.
        const angle = 0.3;
        const branch = layer.segment(
            [0, 0],
            0,
            [200 * Math.sin(angle), 200 * (1 - Math.cos(angle))],
            angle,
            [6, 6]
        );
        const site = newSite();
        expect(side(stem, 50, 1, site).edge).toBe('open');
        expect(side(main, 5, 1, site)).toMatchObject({ edge: 'joined' });
        expect(side(main, 5, 1, site).reach).toBeLessThan(0.1);
        expect(side(main, 5, -1, site)).toMatchObject({ edge: 'open' });
        expect(side(branch, 5, -1, site)).toMatchObject({ edge: 'joined' });
        let last = 0;
        for (let s = 5; s < 45; s += 1) {
            const at = side(main, s, 1, site);
            expect(at.reach).toBeGreaterThan(last);
            last = at.reach;
        }
        expect(last).toBeGreaterThan(2);
        expect(side(main, 60, 1, site).edge).toBe('open');
    });

    it('is not cut by a track that crosses at another height', () => {
        const over = straight(0, 100, 0, [7, 7]);
        new Layer(graph).segment(
            [50, -50],
            Math.PI / 2,
            [50, 50],
            Math.PI / 2,
            [0, 0]
        );
        const site = newSite();
        for (const s of [20, 50, 53]) {
            expect(side(over, s, 1, site)).toMatchObject({
                edge: 'open',
                reach: DECK.half,
            });
        }
        // The girder is 1.8 m deep, or what leaves 4.6 m over the ballast.
        expect(side(over, 0, 1, site).under).toBeCloseTo(4.9, 6);
        expect(side(over, 50, 1, site).under).toBeCloseTo(4.9, 6);
    });

    it('gets thinner over a track that needs the room, and near the ground', () => {
        const over = straight(0, 100, 0, [6, 6]);
        new Layer(graph).segment(
            [50, -50],
            Math.PI / 2,
            [50, 50],
            Math.PI / 2,
            [0, 0]
        );
        const site = newSite();
        expect(side(over, 50, 1, site).under).toBeCloseTo(4.6, 6);
        expect(side(over, 0, 1, site).under).toBeCloseTo(3.9, 6);
        const low = straight(0, 100, 100, [2, 2]);
        expect(side(low, 50, 1).under).toBeCloseTo(0.4, 6);
    });
});

it('gets thinner little by little beside a track that falls away', () => {
    for (const y of [4, 7]) {
        const n = straight(0, 300, 40 * y, [9, 9]);
        straight(0, 300, 40 * y + y, [9, 0]);
        const site = newSite();
        const depth = (s: number) => {
            const { top, under } = site.deck(n, site.path(n).at(s));
            return top - under;
        };
        for (let s = 0; s < 300; s += 1)
            expect(Math.abs(depth(s + 1) - depth(s))).toBeLessThan(0.05);
    }
});
