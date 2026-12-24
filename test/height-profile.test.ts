import { beforeEach, describe, expect, it } from 'bun:test';

import { HeightProfile, type SegmentHeights } from '../src/index.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer } from './junction-layouts.js';

const STEPS = 400;

/** An end with a slope, and all the room there is. */
const at = (slope: number) => ({ slope, room: Infinity });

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
        ['level to level', 80, { from: 0, to: 3.2, start: at(0), end: at(0) }],
        [
            'down, and long',
            900,
            { from: 9, to: -9, start: at(0), end: at(-0.01) },
        ],
        ['one end free', 60, { from: 1, to: 4, start: at(0) }],
        ['the other end free', 60, { from: 1, to: 4, end: at(0.02) }],
        ['short and steep', 2, { from: 0, to: 1.5, start: at(0), end: at(0) }],
        ['gentle', 100, { from: 0, to: 0.01, start: at(0), end: at(0) }],
    ])(
        'runs from end to end without a jump or a corner: %s',
        (_name, length, heights) => {
            const points = read(length, heights);
            const { from, to, start, end } = heights;
            const mean = (to - from) / length;
            expect(points[0]!.z).toBe(from);
            expect(points.at(-1)!.z).toBe(to);
            // Where it joins nothing it is as steep as it is on average.
            expect(points[0]!.slope).toBeCloseTo(start?.slope ?? mean, 12);
            expect(points.at(-1)!.slope).toBeCloseTo(end?.slope ?? mean, 12);
            for (const [i, p] of points.entries()) {
                // Never back, and at most a third steeper than on average.
                expect(p.slope / mean).toBeGreaterThanOrEqual(0);
                expect(p.slope / mean).toBeLessThanOrEqual(4 / 3 + 1e-9);
                if (i === 0) continue;
                const last = points[i - 1]!;
                const step = p.s - last.s;
                // A bend takes a sixth of the segment, or a radius of 400 m.
                const most = Math.max(
                    Math.abs((4 / 3) * mean) / (length / 6),
                    1 / 400
                );
                // The slope is the height's, but for a step in which the bend
                // changes.
                const rise = ((p.slope + last.slope) / 2) * step;
                expect(Math.abs(p.z - last.z - rise)).toBeLessThanOrEqual(
                    (most * step * step) / 7 + 1e-9
                );
                expect(Math.abs(p.slope - last.slope)).toBeLessThanOrEqual(
                    most * step + 1e-9
                );
            }
        }
    );

    it('is straight between ends that have no slope, or its own', () => {
        for (const slopes of [{}, { start: at(0.05), end: at(0.05) }]) {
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
            start: at(0),
            end: at(0),
        }))
            expect([p.z, p.slope]).toEqual([3, 0]);
    });

    it('leaves track beyond its bends where it was', () => {
        const [length, slope] = [1000, 0.02];
        const points = read(length, {
            from: 0,
            to: length * slope,
            start: at(0),
            end: at(0),
        });
        // Up to a third steeper, at a radius of 400 m, and as far again twice.
        const turn = (400 * 4 * slope) / 3;
        const steepest = points.reduce((a, b) => (b.slope > a.slope ? b : a));
        expect(Math.min(steepest.s, length - steepest.s)).toBeCloseTo(turn, -1);
        for (const { s, z } of points) {
            const off = Math.abs(z - s * slope);
            if (Math.min(s, length - s) >= 3 * turn)
                expect(off).toBeLessThan(1e-9);
            // Nor is it ever far from there.
            expect(off).toBeLessThan(0.09);
        }
        expect(Math.max(...points.map(p => p.z - p.s * slope))).toBeGreaterThan(
            0.07
        );
    });

    it('bends the same whatever its length, given the same room', () => {
        const start = { slope: 0, room: 20 };
        const short = new HeightProfile(40, { from: 0, to: 1, start });
        const long = new HeightProfile(200, { from: 0, to: 5, start });
        for (let s = 0; s <= 40; s += 0.5)
            expect(long.heightAt(s)).toBeCloseTo(short.heightAt(s), 9);
        // It keeps to the room.
        expect(long.heightAt(19)).toBeLessThan(19 * 0.025 - 1e-6);
        expect(long.heightAt(20)).toBeCloseTo(20 * 0.025, 9);
    });

    it('holds its ends beyond them, and copes with no length', () => {
        const profile = new HeightProfile(10, { from: 1, to: 2 });
        expect([profile.heightAt(-1), profile.heightAt(11)]).toEqual([1, 2]);
        const point = new HeightProfile(0, { from: 1, to: 1, start: at(0) });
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
            const { start, end } = graph.getSegmentHeights(n)!;
            const { slope } = (Math.abs(curve.get(0).x) < 1e-6 ? start : end)!;
            return curve.get(1).x > curve.get(0).x ? slope : 0 - slope;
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
            end: { slope: 0, room: 25 },
        });
        expect(graph.getSegmentHeights(next)).toMatchObject({
            from: 2,
            to: 2,
            start: { slope: 0 },
        });
    });

    it('gives segments that part side by side the same room', () => {
        for (const backwards of [false, true]) {
            const layer = new Layer(graph, { backwards });
            const y = backwards ? 500 : 0;
            const lay = (x0: number, x1: number, dy: number, rise: number) =>
                layer.segment([x0, y], 0, [x1, y + dy], 0.02 * dy, [
                    1,
                    1 + rise,
                ]);
            const before = layer.segment([-30, y], 0, [0, y], 0, [1, 1]);
            const laid = [
                lay(0, 100, 0, 2.5),
                lay(0, 40, 4, 1),
                // It stays level, so it has no bend to share.
                lay(0, 20, -4, 0),
            ];
            const rooms = laid.slice(0, 2).map(n => {
                const { start, end } = graph.getSegmentHeights(n)!;
                return (backwards ? end : start)!.room;
            });
            const short = graph.getTrackSegmentCurve(laid[1]!)!.fullLength;
            expect(rooms).toEqual([short / 2, short / 2]);
            expect(graph.getSegmentHeights(before)).toMatchObject({
                from: 1,
                to: 1,
            });
        }
    });

    it('is null for a segment that is not there', () => {
        expect(graph.getSegmentHeights(7)).toBeNull();
    });
});
