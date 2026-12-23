import { BCurve } from '@ue-too/curve';

type XY = [number, number];

const records = new URL('../core/tests/records/', import.meta.url);

/** Mulberry32, so every run records the same cases. */
const seeded = (seed: number) => (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const bcurve = (points: XY[]) => new BCurve(points.map(([x, y]) => ({ x, y })));
const xy = ({ x, y }: { x: number; y: number }): XY => [x, y];

function recordCurve(points: XY[]) {
    const curve = bcurve(points);
    const ts = [0, 0.37, 1];
    const at = ts.map(t => xy(curve.get(t)));
    const derivative = ts.map(t => xy(curve.derivative(t)));
    const base = { points, at, derivative, length: curve.fullLength };
    // TypeScript throws for these on a two-point curve.
    if (points.length === 2) {
        return { ...base, split: null, bounds: null, curvature: null };
    }
    const { min, max } = curve.AABB;
    return {
        ...base,
        split: curve.split(0.3).map(half => half.map(xy)),
        bounds: [xy(min), xy(max)],
        curvature: ts.map(t => curve.curvature(t)),
    };
}

function makeCurves(random: () => number) {
    const between = (min: number, max: number) => min + random() * (max - min);
    const cases: XY[][] = [];
    for (let i = 0; i < 54; i++) {
        const count = 2 + (i % 3);
        const shape = Array.from({ length: count }, (): XY => [
            between(-1, 1),
            between(-1, 1),
        ]);
        const scale = between(1, 300) / bcurve(shape).fullLength;
        const [dx, dy] = [between(-500, 500), between(-500, 500)];
        cases.push(shape.map(([x, y]) => [x * scale + dx, y * scale + dy]));
    }
    // Straight, symmetrical and stationary shapes, which random points miss.
    cases.push(
        [
            [0, 0],
            [50, 0],
            [100, 0],
        ],
        [
            [0, 0],
            [0, 40],
            [0, 90],
        ],
        [
            [0, 0],
            [0, 0],
            [60, 30],
        ],
        [
            [0, 0],
            [100, 100],
            [0, 100],
            [100, 0],
        ],
        [
            [0, 0],
            [30, 60],
            [70, -60],
            [100, 0],
        ],
        [
            [5, 5],
            [5, 5],
            [5, 5],
        ]
    );
    return cases.map(recordCurve);
}

function makePairs(random: () => number) {
    const between = (min: number, max: number) => min + random() * (max - min);
    const pairs: [XY[], XY[]][] = [];
    for (let i = 0; i < 10; i++) {
        const size = between(10, 200);
        const [dx, dy] = [between(-500, 500), between(-500, 500)];
        const place = (points: XY[]): XY[] =>
            points.map(([x, y]) => [x * size + dx, y * size + dy]);
        const arch = place([
            [0, 0],
            [0.5, 0.8],
            [1, 0],
        ]);
        const level = (y: number): XY[] =>
            place([
                [-0.1, y],
                [0.45, y],
                [1.1, y],
            ]);
        const offCentre = between(0.1, 0.35);
        // Crossing twice.
        pairs.push([arch, level(offCentre)]);
        // Touching at the apex.
        pairs.push([arch, level(0.4)]);
        // Disjoint, though the second one's box overlaps the arch's.
        pairs.push([
            arch,
            place([
                [0.3, 0],
                [0.5, offCentre / 2],
                [0.7, 0],
            ]),
        ]);
        // Sharing an end.
        pairs.push([
            arch,
            place([
                [1, 0],
                [1.5, between(-0.8, 0.8)],
                [2, between(-0.5, 0.5)],
            ]),
        ]);
        // Two random curves over the same ground, mostly crossing.
        for (const counts of [
            [3, 4],
            [4, 4],
        ]) {
            const [a, b] = counts.map(count =>
                place(
                    Array.from({ length: count }, (): XY => [
                        random(),
                        random(),
                    ])
                )
            );
            pairs.push([a!, b!]);
        }
    }
    return pairs.map(([a, b]) => ({
        a,
        b,
        hits: bcurve(a)
            .getCurveIntersections(bcurve(b))
            .map(({ selfT, otherT }): XY => [selfT, otherT]),
    }));
}

/** Records what the TypeScript code does, for the Rust tests to replay. */
export async function recordAll(): Promise<void> {
    const curves = makeCurves(seeded(1));
    const pairs = makePairs(seeded(2));
    await Bun.write(
        new URL('curves.json', records),
        JSON.stringify({ curves, pairs })
    );
    console.log(
        'Recorded',
        curves.length,
        'curves and',
        pairs.length,
        'curve pairs'
    );
}
