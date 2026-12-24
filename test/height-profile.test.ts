import { beforeEach, describe, expect, it } from 'bun:test';

import { HeightProfile, type SegmentHeights } from '../src/index.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer } from './junction-layouts.js';

const STEPS = 400;

/** Its heights and slopes at even distances. */
function read(length: number, heights: SegmentHeights) {
    const profile = new HeightProfile(length, heights);
    return Array.from({ length: STEPS + 1 }, (_, i) => {
        const s = (length * i) / STEPS;
        return { s, z: profile.heightAt(s), slope: profile.slopeAt(s) };
    });
}

describe('HeightProfile', () => {
    it.each<[string, number, SegmentHeights]>([
        [
            'level to level',
            80,
            { from: 0, to: 3.2, startSlope: 0, endSlope: 0 },
        ],
        [
            'down, and long',
            900,
            { from: 9, to: -9, startSlope: 0, endSlope: -0.01 },
        ],
        ['one end free', 60, { from: 1, to: 4, startSlope: 0 }],
        ['the other end free', 60, { from: 1, to: 4, endSlope: 0.02 }],
        [
            'short and steep',
            2,
            { from: 0, to: 1.5, startSlope: 0, endSlope: 0 },
        ],
        ['gentle', 100, { from: 0, to: 0.01, startSlope: 0, endSlope: 0 }],
    ])(
        'runs from end to end without a jump or a corner: %s',
        (_name, length, heights) => {
            const points = read(length, heights);
            const { from, to, startSlope, endSlope } = heights;
            const mean = (to - from) / length;
            expect(points[0]!.z).toBe(from);
            expect(points.at(-1)!.z).toBe(to);
            if (startSlope !== undefined)
                expect(points[0]!.slope).toBeCloseTo(startSlope, 12);
            if (endSlope !== undefined)
                expect(points.at(-1)!.slope).toBeCloseTo(endSlope, 12);
            for (const [i, p] of points.entries()) {
                // Never back, and at most a third steeper than on average.
                expect(p.slope / mean).toBeGreaterThanOrEqual(0);
                expect(p.slope / mean).toBeLessThanOrEqual(4 / 3 + 1e-9);
                if (i === 0) continue;
                const last = points[i - 1]!;
                const step = p.s - last.s;
                // A bend takes a quarter of the segment, or a radius of 2 km.
                const most = Math.max(
                    Math.abs((4 / 3) * mean) / (length / 4),
                    1 / 2000
                );
                // The slope is the height's, but for a step in which a bend
                // ends.
                const rise = ((p.slope + last.slope) / 2) * step;
                expect(Math.abs(p.z - last.z - rise)).toBeLessThanOrEqual(
                    (most * step * step) / 8 + 1e-9
                );
                expect(Math.abs(p.slope - last.slope)).toBeLessThanOrEqual(
                    most * step + 1e-9
                );
            }
        }
    );

    it('is straight between ends that have no slope, or its own', () => {
        for (const slopes of [{}, { startSlope: 0.05, endSlope: 0.05 }]) {
            for (const p of read(100, { from: 1, to: 6, ...slopes })) {
                expect(p.z).toBeCloseTo(1 + 0.05 * p.s, 9);
                expect(p.slope).toBeCloseTo(0.05, 12);
            }
        }
    });

    it('stays level between two equal heights', () => {
        for (const p of read(70, {
            from: 3,
            to: 3,
            startSlope: 0,
            endSlope: 0,
        }))
            expect([p.z, p.slope]).toEqual([3, 0]);
    });

    it('bends with a radius of 2 km where there is room', () => {
        const points = read(1000, {
            from: 0,
            to: 20,
            startSlope: 0,
            endSlope: 0,
        });
        const bent = points.filter(p => p.slope < 0.0999999 && p.s < 500);
        const steady = points[STEPS / 2]!.slope;
        const reach = points.find(p => p.slope > steady - 1e-9)!.s;
        expect(bent.length).toBeGreaterThan(0);
        expect(Math.abs(reach - 2000 * steady)).toBeLessThanOrEqual(2.5);
        expect(steady).toBeLessThan(0.0212);
    });

    it('holds its ends beyond them, and copes with no length', () => {
        const profile = new HeightProfile(10, { from: 1, to: 2 });
        expect([profile.heightAt(-1), profile.heightAt(11)]).toEqual([1, 2]);
        const point = new HeightProfile(0, { from: 1, to: 1, startSlope: 0 });
        expect([point.heightAt(0), point.slopeAt(0)]).toEqual([1, 0]);
    });
});

describe('TrackGraph.getSegmentHeights', () => {
    let graph: TrackGraph;
    beforeEach(() => {
        graph = new TrackGraph();
    });

    /** The rise per metre eastward at x = 0, of each segment that is there. */
    const slopesAt0 = (segments: number[]) =>
        segments.map(n => {
            const curve = graph.getTrackSegmentCurve(n)!;
            const { startSlope, endSlope } = graph.getSegmentHeights(n)!;
            const slope =
                Math.abs(curve.get(0).x) < 1e-6 ? startSlope : endSlope;
            return curve.get(1).x > curve.get(0).x ? slope! : 0 - slope!;
        });

    for (const backwards of [false, true])
        describe(backwards ? 'laid backwards' : 'laid forwards', () => {
            const lay = (west: number, ...east: number[]) => {
                const layer = new Layer(graph, { backwards });
                return [
                    layer.segment([-100, 0], 0, [0, 0], 0, [5 - west, 5]),
                    ...east.map((rise, i) =>
                        layer.segment([0, 0], 0, [100, 10 * i], 0.2 * i, [
                            5,
                            5 + rise,
                        ])
                    ),
                ];
            };

            it.each<[string, number, number[], number]>([
                ['level, then up', 0, [4], 0],
                ['up, then level', 4, [0], 0],
                ['over a crest', 3, [-3], 0],
                ['through a dip', -3, [3], 0],
                ['up, then steeper', 2, [4], 0.02],
                ['up, then gentler', 4, [2], 0.02],
                ['down, then steeper', -1, [-4], -0.01],
                ['on at the same slope', 3, [3], 0.03],
                ['a branch that stays level', 3, [3, 0], 0],
                ['branches that both climb', 4, [3, 2.5], 0.025],
            ])('%s', (_name, west, east, slope) => {
                const laid = lay(west, ...east);
                expect(laid).toHaveLength(1 + east.length);
                for (const its of slopesAt0(laid))
                    expect(Math.abs(its - slope)).toBeLessThan(6e-4);
                // All the same, whatever the lengths.
                expect(new Set(slopesAt0(laid)).size).toBe(1);
            });
        });

    it('leaves an end that joins nothing without a slope', () => {
        const layer = new Layer(graph);
        const n = layer.segment([0, 0], 0, [50, 0], 0, [0, 2]);
        expect(graph.getSegmentHeights(n)).toEqual({ from: 0, to: 2 });
        const next = layer.segment([50, 0], 0, [90, 0], 0, [2, 2]);
        expect(graph.getSegmentHeights(n)).toEqual({
            from: 0,
            to: 2,
            endSlope: 0,
        });
        expect(graph.getSegmentHeights(next)).toEqual({
            from: 2,
            to: 2,
            startSlope: 0,
        });
    });

    it('is null for a segment that is not there', () => {
        expect(graph.getSegmentHeights(7)).toBeNull();
    });
});
