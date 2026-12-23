import { BCurve } from '@ue-too/curve';

import { GenericEntityManager } from '../../src/shared/entity-manager.js';
import { RTree, Rectangle } from '../../src/shared/r-tree.js';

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

/**
 * A script of inserts, inserts at a chosen number and removals. Every value is
 * its step, so the listing also shows that values stay with their numbers.
 */
function recordStore(random: () => number) {
    const manager = new GenericEntityManager<number>(10);
    const below = (n: number) => Math.floor(random() * n);
    return Array.from({ length: 200 }, (_, step) => {
        const live = manager.getLivingEntitesIndex();
        const roll = random();
        // Filling and draining by turns, to grow and to reuse numbers.
        const inserting = step % 80 < 50 ? 0.7 : 0.2;
        let op: 'insert' | 'insertAt' | 'remove';
        let n: number | null;
        let ok = true;
        if (roll < 0.1) {
            op = 'insertAt';
            // Now and then far enough out to grow several times over.
            n = below(random() < 0.05 ? 2000 : 60);
            try {
                manager.createEntityWithId(n, step);
            } catch {
                ok = false;
            }
        } else if (roll < 0.1 + 0.9 * inserting || live.length === 0) {
            op = 'insert';
            n = manager.createEntity(step);
        } else {
            op = 'remove';
            n = random() < 0.9 ? live[below(live.length)]! : below(100);
            ok = manager.getEntity(n) !== null;
            if (ok) manager.destroyEntity(n);
        }
        const listing = manager
            .getLivingEntitiesWithIndex()
            .map(({ index, entity }) => [index, entity]);
        return { op, n, ok, listing };
    });
}

type Box = [number, number, number, number];

/**
 * A script of insertions and removals, each followed by a search of one area
 * and of everything, whose order shows how the tree is built.
 */
function recordIndex(random: () => number, onGrid: boolean) {
    const tree = new RTree<number>();
    const below = (n: number) => Math.floor(random() * n);
    const rectangle = (box: Box) => new Rectangle(...box);
    // A coarse grid gives equal areas, shared edges, flat and repeated boxes.
    const coordinate = () => (onGrid ? below(8) : random() * 1000 - 500);
    const box = (size: number): Box => {
        const [x, y] = [coordinate(), coordinate()];
        const side = () => (onGrid ? below(3) : random() * size);
        return [x, y, x + side(), y + side()];
    };
    const live: [number, Box][] = [];
    return Array.from({ length: 200 }, (_, step) => {
        // Growing, then draining to empty and starting again.
        const inserting = step % 130 < 80 ? 0.8 : 0.1;
        let op: 'insert' | 'remove';
        let item: number;
        let bounds: Box;
        let ok = true;
        if (random() < inserting || live.length === 0) {
            op = 'insert';
            [item, bounds] = [step, box(100)];
            tree.insert(rectangle(bounds), item);
            live.push([item, bounds]);
        } else {
            op = 'remove';
            const index = below(live.length);
            [item, bounds] = live[index]!;
            // Sometimes the right item under the wrong box, which stays.
            if (random() < 0.05) bounds = box(100);
            ok = tree.remove(rectangle(bounds), item);
            if (ok) live.splice(index, 1);
        }
        const area = box(600);
        return {
            op,
            item,
            bounds,
            ok,
            area,
            found: tree.search(rectangle(area)),
            all: tree.search(new Rectangle(-1e9, -1e9, 1e9, 1e9)),
        };
    });
}

function recordStorage() {
    // TypeScript logs each time the storage grows.
    const { info } = console;
    console.info = () => {};
    try {
        const random = seeded(3);
        const scripts = Array.from({ length: 20 }, (_, i) => i);
        return {
            stores: scripts.map(() => recordStore(random)),
            indexes: scripts.map(i => recordIndex(random, i % 2 === 0)),
        };
    } finally {
        console.info = info;
    }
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
    const storage = recordStorage();
    await Bun.write(new URL('storage.json', records), JSON.stringify(storage));
    console.log(
        'Recorded',
        storage.stores.length,
        'storage and',
        storage.indexes.length,
        'index scripts'
    );
}
