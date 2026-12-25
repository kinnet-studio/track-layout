import { BCurve } from '@ue-too/curve';
import type { Point } from '@ue-too/math';
import { describe, expect, it, spyOn } from 'bun:test';

import { derivativeAlong, pointAlong } from '../src/shared/along-curve.js';

const CURVES: [string, [number, number][]][] = [
    [
        'a straight line',
        [
            [0, 0],
            [10, 0],
            [20, 0],
            [30, 0],
        ],
    ],
    [
        'a straight line with uneven control points',
        [
            [5, 5],
            [6, 6],
            [80, 80],
        ],
    ],
    [
        'a quadratic bend',
        [
            [0, 0],
            [120, 10],
            [150, 160],
        ],
    ],
    [
        'an S',
        [
            [0, 0],
            [90, 0],
            [10, 60],
            [100, 60],
        ],
    ],
    [
        'a loop',
        [
            [0, 0],
            [200, 100],
            [-100, 100],
            [100, 0],
        ],
    ],
    [
        'a curve that stops on the way',
        [
            [0, 0],
            [100, 0],
            [0, 0],
            [100, 0],
        ],
    ],
    [
        'a long curve far from the origin',
        [
            [250000, -900000],
            [251000, -900000],
            [252000, -899000],
            [252500, -897000],
        ],
    ],
    [
        'a curve of no length',
        [
            [7, 7],
            [7, 7],
            [7, 7],
        ],
    ],
];

const curveOf = (points: [number, number][]) =>
    new BCurve(points.map(([x, y]) => ({ x, y })));

/** x and y alone: asked, the library gives its curve's points a z of 0. */
const xy = ({ x, y }: Point) => [x, y];

/** Even steps, as the meshes take them, and places between and outside. */
const FRACTIONS = [
    ...Array.from({ length: 16 }, (_, i) => i / 15),
    ...Array.from({ length: 101 }, (_, i) => i / 100),
    1 / 3,
    0.123456789,
    0.9999999,
    -0.1,
    1.1,
];

describe('along a curve', () => {
    it.each(CURVES)('gives the points of the library on %s', (_, points) => {
        const theirs = curveOf(points);
        const ours = curveOf(points);

        for (const f of FRACTIONS) {
            expect(xy(pointAlong(ours, f))).toEqual(
                xy(theirs.getPointbyPercentage(f))
            );
            expect(xy(derivativeAlong(ours, f))).toEqual(
                xy(theirs.derivativeByPercentage(f))
            );
        }
    });

    it('follows a curve whose control points are changed', () => {
        const curve = curveOf([
            [0, 0],
            [10, 0],
            [20, 0],
        ]);
        pointAlong(curve, 0.5);

        curve.setControlPoints([
            { x: 0, y: 0 },
            { x: 0, y: 30 },
            { x: 0, y: 90 },
        ]);

        const fresh = curveOf([
            [0, 0],
            [0, 30],
            [0, 90],
        ]);
        expect(xy(pointAlong(curve, 0.5))).toEqual(
            xy(fresh.getPointbyPercentage(0.5))
        );
    });

    it('works out only the lengths it looks at', () => {
        const curve = curveOf([
            [0, 0],
            [10, 0],
            [20, 5],
            [30, 5],
        ]);
        const looks = spyOn(curve, 'lengthAtT');

        pointAlong(curve, 0.4);

        // A search through a thousand lengths, not the thousand.
        expect(looks.mock.calls.length).toBeGreaterThan(0);
        expect(looks.mock.calls.length).toBeLessThanOrEqual(10);
    });
});
