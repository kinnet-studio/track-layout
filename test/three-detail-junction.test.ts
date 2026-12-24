import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { TrackPaths } from '../src/three/detail/track-paths.js';
import { TrackGraph } from '../src/tracks/track.js';
import {
    Layer,
    layCurvedDiamond,
    layDiamond,
    layScissors,
    laySlip,
} from './junction-layouts.js';

let graph: TrackGraph;
let infoSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
});
afterEach(() => infoSpy.mockRestore());

const segments = () => [...graph.trackCurveManager.livingEntities];

describe('TrackPaths.crossings', () => {
    /** Every crossing, as the points where its two paths meet. */
    function found() {
        const paths = new TrackPaths(graph);
        const seen = new Map<string, { x: number; y: number }>();
        for (const n of segments()) {
            for (const { a, b, sa, sb } of paths.crossings(n)) {
                expect(a).toBeLessThan(b);
                const p = paths.path(a)!.at(sa);
                const q = paths.path(b)!.at(sb);
                expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThan(0.002);
                seen.set(`${a} ${b} ${sa.toFixed(2)}`, p);
            }
        }
        return [...seen.values()];
    }

    /** What the track model's own, slower search finds. */
    function known() {
        const curves = graph.trackCurveManager;
        return segments().flatMap(n =>
            curves
                .getCrossings(n)
                .filter(c => c.otherSegment > n)
                .map(c => {
                    const p = curves
                        .getTrackSegmentWithJoints(n)!
                        .curve.get(c.t);
                    return { x: p.x, y: -p.y };
                })
        );
    }

    for (const [name, count, lay] of [
        ['a diamond', 1, () => layDiamond(new Layer(graph), 0.125)],
        [
            'a square crossing',
            1,
            () => layDiamond(new Layer(graph), Math.PI / 2),
        ],
        ['a slip', 1, () => laySlip(new Layer(graph), 8, 112)],
        [
            'a curved crossing',
            1,
            () => layCurvedDiamond(new Layer(graph), 0.2, 150),
        ],
        [
            'a scissors crossover',
            1,
            () => layScissors(new Layer(graph), 4, 8, 200),
        ],
        [
            'a turned one, laid backwards',
            1,
            () =>
                laySlip(new Layer(graph, { turn: 2, backwards: true }), 9, 150),
        ],
    ] as const) {
        it(`finds ${name} where the track model does`, () => {
            lay();
            const mine = found();
            const theirs = known();
            expect(theirs).toHaveLength(count);
            expect(mine).toHaveLength(count);
            for (const p of theirs) {
                const nearest = Math.min(
                    ...mine.map(q => Math.hypot(p.x - q.x, p.y - q.y))
                );
                expect(nearest).toBeLessThan(0.005);
            }
        });
    }

    it('finds both crossings of an arc and its chord', () => {
        const layer = new Layer(graph);
        layer.segment([-50, 0], 0, [50, 0], 0);
        layer.segment([-30, -3], 0.4, [30, -3], -0.4);
        expect(found()).toHaveLength(2);
    });

    it('leaves out bridges, shared joints and tracks that only touch', () => {
        layDiamond(new Layer(graph), 0.3, { heights: [0, 5] });
        const layer = new Layer(graph, { at: [200, 0] });
        layer.segment([0, 0], 0, [40, 0], 0);
        layer.segment([0, 0], 0, [40, 4], 0.2);
        layer.segment([-40, 0], 0, [0, 0], 0);
        // An arc that touches the first track's line half way along.
        layer.segment([10, -0.25], 0.1, [20, -0.25], -0.1);
        expect(found()).toEqual([]);
    });

    it('follows heights at the crossing, not at the ends', () => {
        const layer = new Layer(graph);
        layer.segment([-20, 0], 0, [20, 0], 0, [0, 2]);
        layer.segment([0, -20], Math.PI / 2, [0, 20], Math.PI / 2, [2, 0]);
        // Laying a sloped track splits it, so look at the pieces together.
        expect(found()).toHaveLength(1);
    });

    it('is much quicker than the track model, and remembers', () => {
        laySlip(new Layer(graph), 8, 112);
        const all = segments();
        const quickest = (search: () => (n: number) => unknown) =>
            Math.min(
                ...[0, 1, 2, 3].map(() => {
                    const find = search();
                    const start = performance.now();
                    for (const n of all) find(n);
                    return performance.now() - start;
                })
            );
        const mine = quickest(() => {
            const paths = new TrackPaths(graph);
            return n => paths.crossings(n);
        });
        const model = quickest(
            () => n => graph.trackCurveManager.getCrossings(n)
        );
        expect(mine).toBeLessThan(model / 4);
        const paths = new TrackPaths(graph);
        expect(paths.crossings(all[0]!)).toBe(paths.crossings(all[0]!));
        expect(paths.path(all[0]!)).toBe(paths.path(all[0]!));
    });

    it('looks again after a change', () => {
        const [a, b] = layDiamond(new Layer(graph), 0.125);
        const paths = new TrackPaths(graph);
        expect(paths.crossings(a)).toHaveLength(1);
        graph.removeTrackSegment(b);
        expect([...paths.forget([b])].sort()).toEqual([a, b].sort());
        expect(paths.crossings(a)).toEqual([]);
        expect(paths.path(b)).toBeNull();
    });
});
