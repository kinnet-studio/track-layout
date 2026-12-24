import { BCurve } from '@ue-too/curve';

import { sampleCurve } from '../../src/three/geometry.js';
import { getElevationAtT } from '../../src/tracks/utils.js';

type Case = {
    name: string;
    controls: number[];
    from: number;
    to: number;
    spacing: number;
};
type Fixture = Case & {
    ts: number[];
    query: (number | null)[];
    segment: number[];
    centerline: number[] | null;
};
type Native = {
    query_curve(controls: Float64Array, ts: Float64Array): Float64Array;
    sample_segment(
        controls: Float64Array,
        from: number,
        to: number
    ): Float64Array;
    sample_centerline(controls: Float64Array, spacing: number): Float64Array;
    sample_turnout(spec: Float64Array): Float64Array;
};
const cases: Case[] = [
    {
        name: 'straight',
        controls: [0, 0, 120, 40],
        from: 1,
        to: 8,
        spacing: 2.35,
    },
    {
        name: 'quadratic',
        controls: [0, 0, 60, 45, 120, 0],
        from: 0,
        to: 0,
        spacing: 2.35,
    },
    {
        name: 'cubic-s',
        controls: [0, 0, 40, 80, 80, -60, 140, 0],
        from: -5,
        to: 12,
        spacing: 2.35,
    },
    {
        name: 'stationary-end',
        controls: [0, 0, 0, 0, 20, 40, 80, 0],
        from: 3,
        to: 9,
        spacing: 2.35,
    },
    {
        name: 'stationary-start-end',
        controls: [0, 0, 0, 0, 80, 60, 80, 60],
        from: 0,
        to: 45,
        spacing: 2.35,
    },
    {
        name: 'large-offset',
        controls: [
            1000000, 2000000, 1000040, 2000050, 1000060, 1999970, 1000120,
            2000000,
        ],
        from: 30,
        to: -5,
        spacing: 2.35,
    },
    {
        name: 'reverse',
        controls: [10, 3, -10, 3, -30, 3],
        from: 0,
        to: 0,
        spacing: 2.35,
    },
    {
        name: 'loop',
        controls: [0, 0, 100, 100, -100, 100, 0, 0],
        from: -2,
        to: 3,
        spacing: 2.35,
    },
    {
        name: 'coincident',
        controls: [4, 5, 4, 5, 4, 5],
        from: 0,
        to: 0,
        spacing: 2.35,
    },
    {
        name: 'cusp',
        controls: [0, 0, 30, 0, 0, 0],
        from: 0,
        to: 1,
        spacing: 2.35,
    },
];
const ts = [0, 0.125, 0.3, 0.5, 0.77, 0.9, 1];
const curveFor = (c: Case) =>
    new BCurve(
        Array.from({ length: c.controls.length / 2 }, (_, i) => ({
            x: c.controls[2 * i],
            y: c.controls[2 * i + 1],
        }))
    );
const query = (c: Case, curve: BCurve, params: number[]) =>
    params.flatMap(t => {
        const p = curve.get(t);
        const d = curve.derivative(t);
        // A linear curve has zero curvature unless its derivative vanishes.
        const k =
            c.controls.length === 4
                ? Math.hypot(d.x, d.y) === 0
                    ? NaN
                    : 0
                : curve.curvature(t);
        return [p.x, p.y, d.x, d.y, k, curve.lengthAtT(t)];
    });
// The core knows one segment and not its joints, so its height goes straight
// from end to end by t, as `getElevationAtT` has it. Only `TrackScene` bends.
const segment = (curve: BCurve, c: Case) =>
    sampleCurve(curve, t =>
        getElevationAtT(t, { elevation: { from: c.from, to: c.to } })
    ).flatMap(p => [p.x, p.y, p.z, p.t, p.normal.x, p.normal.y]);

// Independent reference for new uniform sampler, using a dense chord table
// rather than Rust's composite Gauss-Legendre quadrature and root finding.
function denseCenterline(curve: BCurve, spacing: number): number[] | null {
    const steps = 32768;
    const lengths = new Float64Array(steps + 1);
    let previous = curve.get(0);
    for (let i = 1; i <= steps; i++) {
        const p = curve.get(i / steps);
        lengths[i] =
            lengths[i - 1] + Math.hypot(p.x - previous.x, p.y - previous.y);
        previous = p;
    }
    const total = lengths[steps];
    if (total < 1e-10) return null;
    const n = Math.max(1, Math.ceil(total / spacing));
    const ds = total / n;
    const out = [ds, total];
    let panel = 1;
    for (let i = 0; i <= n; i++) {
        const s = i === n ? total : i * ds;
        while (panel < steps && lengths[panel] < s) panel++;
        const span = lengths[panel] - lengths[panel - 1];
        const t =
            i === 0
                ? 0
                : i === n
                  ? 1
                  : (panel -
                        1 +
                        (span === 0 ? 0 : (s - lengths[panel - 1]) / span)) /
                    steps;
        const p = curve.get(t);
        out.push(p.x, p.y, t, s);
    }
    return out;
}
export function makeFixtures(): Fixture[] {
    return cases.map(c => {
        const curve = curveFor(c);
        return {
            ...c,
            ts,
            query: query(c, curve, ts).map(v => (Number.isNaN(v) ? null : v)),
            segment: segment(curve, c),
            centerline: denseCenterline(curve, c.spacing),
        };
    });
}
export function verify(native: Native, fixtures: Fixture[]) {
    const maxError = { query: 0, segment: 0, centerline: 0 };
    function compare(
        kind: keyof typeof maxError,
        name: string,
        actual: Float64Array,
        expected: (number | null)[]
    ) {
        if (actual.length !== expected.length)
            throw Error(
                name +
                    ' ' +
                    kind +
                    ' wrong length ' +
                    actual.length +
                    ' != ' +
                    expected.length
            );
        expected.forEach((v, i) => {
            const got = actual[i];
            if (v === null) {
                if (!Number.isNaN(got))
                    throw Error(name + ' expected NaN at ' + i);
                return;
            }
            const tol =
                kind === 'centerline'
                    ? i >= 2 && (i - 2) % 4 === 2
                        ? 0.0001
                        : 0.002
                    : 1e-8 + Math.abs(v) * 1e-12;
            const err = Math.abs(got - v);
            if (!Number.isFinite(got) || err > tol)
                throw Error(
                    name +
                        ' ' +
                        kind +
                        ' index ' +
                        i +
                        ': ' +
                        got +
                        ' != ' +
                        v +
                        ' (error ' +
                        err +
                        ')'
                );
            maxError[kind] = Math.max(maxError[kind], err);
        });
    }
    let comparisons = 0;
    for (const c of fixtures) {
        const controls = Float64Array.from(c.controls);
        compare(
            'query',
            c.name,
            native.query_curve(controls, Float64Array.from(c.ts)),
            c.query
        );
        compare(
            'segment',
            c.name,
            native.sample_segment(controls, c.from, c.to),
            c.segment
        );
        comparisons += c.query.length + c.segment.length;
        if (c.centerline) {
            const center = native.sample_centerline(controls, c.spacing);
            compare('centerline', c.name, center, c.centerline);
            if (
                center[0] > c.spacing + 1e-9 ||
                center[4] !== 0 ||
                center[center.length - 2] !== 1
            )
                throw Error('centerline endpoints/spacing');
            comparisons += center.length;
        }
    }
    function rejects(fn: () => unknown) {
        try {
            fn();
        } catch {
            return;
        }
        throw Error('invalid input unexpectedly accepted');
    }
    rejects(() =>
        native.query_curve(Float64Array.of(0, 0), Float64Array.of(0))
    );
    rejects(() =>
        native.query_curve(Float64Array.of(0, 0, 1, 1), Float64Array.of(NaN))
    );
    rejects(() => native.sample_segment(Float64Array.of(0, 0, 1, 1), NaN, 0));
    rejects(() => native.sample_centerline(Float64Array.of(4, 5, 4, 5), 2));
    rejects(() => native.sample_centerline(Float64Array.of(0, 0, 1, 1), 0));
    rejects(() => native.sample_centerline(Float64Array.of(0, 0, 1, 1), 1e-12));
    for (const gauge of [1.067, 1.435]) {
        const spec = (angle: number) =>
            Float64Array.of(0, 0, 1, 0, 150, angle, gauge, 0.065, 0.25);
        const a = native.sample_turnout(spec(12));
        const b = native.sample_turnout(spec(-12));
        const near = (x: number, y: number) => {
            if (!Number.isFinite(x) || Math.abs(x - y) > 1e-7)
                throw Error('turnout invariant: ' + x + ' != ' + y);
        };
        if (a[0] !== 1 || a.length !== 22 + a[1] * 10 || a.length !== b.length)
            throw Error('turnout wire header');
        near(a[2], 150 * Math.sin(Math.PI / 15));
        near(a[7], (gauge + 0.065) / 2);
        near(a[5], b[5]);
        near(a[6], -b[6]);
        near(a[6], a[7]);
        near(a[a.length - 5], 150 * (1 - Math.cos(Math.PI / 15)));
        for (let i = 22; i < a.length; i += 10) {
            near(a[i + 4], b[i + 4]);
            near(a[i + 5], -b[i + 5]);
            near(Math.hypot(a[i + 8], a[i + 9]), 1);
            if (i > 22 && (a[i] <= a[i - 10] || a[i + 1] <= a[i - 9]))
                throw Error('turnout stations are not increasing');
        }
        comparisons += a.length + b.length;
    }
    rejects(() =>
        native.sample_turnout(
            Float64Array.of(0, 0, 1, 0, 30, 3, 1.435, 0.065, 0.25)
        )
    );
    rejects(() =>
        native.sample_turnout(
            Float64Array.of(0, 0, 0, 0, 150, 12, 1.067, 0.065, 0.25)
        )
    );
    return { cases: fixtures.length, comparisons, maxError };
}
function measure(task: () => number) {
    let checksum = 0;
    for (let i = 0; i < 30; i++) checksum += task();
    const rates = [];
    for (let round = 0; round < 5; round++) {
        let times = 0;
        const start = performance.now();
        do {
            for (let i = 0; i < 10; i++) {
                checksum += task();
                times++;
            }
        } while (performance.now() - start < 100);
        rates.push((performance.now() - start) / times);
    }
    rates.sort((a, b) => a - b);
    if (!Number.isFinite(checksum)) throw Error('invalid benchmark checksum');
    return rates[2];
}
export function benchmark(native: Native) {
    // Same inputs and output representation, including calls through WASM.
    // The reference reuses constructed BCurve objects (its arc-length cache is warm).
    const inputs = cases.slice(0, 8).map(c => ({
        c,
        curve: curveFor(c),
        controls: Float64Array.from(c.controls),
        params: Float64Array.from(ts),
    }));
    const tsSample = () =>
        inputs.reduce((sum, { c, curve }) => sum + segment(curve, c).length, 0);
    const wasmSample = () =>
        inputs.reduce(
            (sum, { c, controls }) =>
                sum + native.sample_segment(controls, c.from, c.to).length,
            0
        );
    const tsQuery = () =>
        inputs.reduce(
            (sum, { c, curve }) => sum + query(c, curve, ts).length,
            0
        );
    const wasmQuery = () =>
        inputs.reduce(
            (sum, { controls, params }) =>
                sum + native.query_curve(controls, params).length,
            0
        );
    const tsSampleMs = measure(tsSample),
        wasmSampleMs = measure(wasmSample);
    const tsQueryMs = measure(tsQuery),
        wasmQueryMs = measure(wasmQuery);
    return {
        segmentsPerBatch: inputs.length,
        queryParametersPerSegment: ts.length,
        medianMsPerBatch: {
            tsSample: tsSampleMs,
            wasmSample: wasmSampleMs,
            tsQueryWarmCache: tsQueryMs,
            wasmQuery: wasmQueryMs,
        },
        sampleSpeedup: tsSampleMs / wasmSampleMs,
        querySpeedup: tsQueryMs / wasmQueryMs,
    };
}
