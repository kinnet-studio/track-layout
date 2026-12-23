import { BCurve } from '@ue-too/curve';

import { levelsToMetres } from '../../../src/tracks/heights.js';
import type { SegmentStyle } from '../../../src/tracks/segment-style.js';
import { TrackGraph } from '../../../src/tracks/track.js';
import fixture from '../../../test/fixtures/banana-scene-b26692b.json';
import { type XY, apart, asJson, bcurve, point, seeded, xy } from './shared.js';

/** Snapping is only compared on segments short enough for TypeScript. */
const LONGEST = 100;
/** Above the largest error of TypeScript's projection at that length. */
const PROJECTION_MARGIN = 0.1;

/** Tolerances for single values, by their path in the step. */
export type Slack = Record<string, number>;

type Step = {
    slack?: Slack;
    op: string;
    args: unknown[];
    result: { ok: unknown } | { refused: true; reason?: string };
    events: unknown[];
    state: unknown;
};

/** How many pointers were recorded, and why others were left out. */
export const pointers = {
    recorded: 0,
    tooClose: 0,
    disagreed: 0,
    tooSlack: 0,
    otherHeight: 0,
};

/**
 * How far a tangent or curvature read at TypeScript's `t` may be from the one
 * at the true nearest point: as much as they change over `margin` metres of
 * curve either side.
 */
export function slackAt(
    curve: BCurve,
    t: number,
    margin: number,
    unit: boolean
): { tangent: [number, number]; curvature: number } {
    const tangent = (u: number): XY => {
        const [x, y] = xy(curve.derivative(u));
        const length = unit ? Math.hypot(x, y) || 1 : 1;
        return [x / length, y / length];
    };
    const speed = Math.hypot(...xy(curve.derivative(t)));
    const reach = margin / speed;
    const near = [-1, -0.5, 0.5, 1].map(k =>
        Math.min(1, Math.max(0, t + k * reach))
    );
    const most = (of: (u: number) => number) =>
        1e-9 + Math.max(...near.map(u => Math.abs(of(u) - of(t))));
    return {
        tangent: [most(u => tangent(u)[0]), most(u => tangent(u)[1])],
        curvature: most(u => curve.curvature(u)),
    };
}

/** The nearest `t`, far more finely than TypeScript's own projection. */
export function nearestT(curve: BCurve, p: XY): number {
    const at = (t: number) => apart(p, xy(curve.get(t)));
    let best = 0;
    for (let i = 1; i <= 1000; i++) {
        if (at(i / 1000) < at(best)) best = i / 1000;
    }
    let [low, high] = [Math.max(0, best - 0.001), Math.min(1, best + 0.001)];
    for (let i = 0; i < 60; i++) {
        const [a, b] = [(2 * low + high) / 3, (low + 2 * high) / 3];
        if (at(a) <= at(b)) high = b;
        else low = a;
    }
    return at(low) < at(best) ? low : best;
}

/**
 * A TypeScript graph that notes each call made to it, its result, its events
 * and the graph afterwards. The operations are named after the Rust core's.
 */
export class Session {
    graph!: TrackGraph;
    readonly steps: Step[] = [];
    protected events: unknown[] = [];
    private protectedSegments = new Set<number>();
    private style: Partial<SegmentStyle> = {};
    private buffer = 0.5;

    constructor(readonly name: string) {
        this.fresh();
    }

    private fresh(): void {
        const graph = new TrackGraph();
        const curves = graph.trackCurveManager;
        curves.onRemoveTrackSegment(n => this.events.push(['remove', n]));
        curves.onAddTrackSegment(n => this.events.push(['add', n]));
        graph.onSegmentElevationChanged(n =>
            this.events.push(['elevation', n])
        );
        graph.onSegmentSplit(info => this.events.push(['split', info]));
        graph.setSegmentProtectionCheck(n => this.protectedSegments.has(n));
        graph.setNewSegmentStyle(this.style);
        graph.projectionBuffer = this.buffer;
        this.graph = graph;
    }

    protected note(
        op: string,
        args: unknown[],
        result: Step['result'],
        slack?: Slack
    ): void {
        const events = this.events;
        this.events = [];
        this.steps.push(
            asJson({
                op,
                args,
                result,
                events,
                state: this.graph.serialize(),
                slack,
            })
        );
    }

    protected done(
        op: string,
        args: unknown[],
        value: unknown = null,
        slack?: Slack
    ): void {
        this.note(op, args, { ok: value }, slack);
    }

    protected refused(op: string, args: unknown[], reason?: string): void {
        this.note(op, args, { refused: true, reason });
    }

    joints(): number[] {
        return this.graph.getJoints().map(j => j.jointNumber);
    }

    segments(): number[] {
        return [...this.graph.trackCurveManager.livingEntities];
    }

    segment(n: number) {
        return this.graph.trackCurveManager.getTrackSegmentWithJoints(n);
    }

    joint(position: XY, tangent: XY = [1, 0], elevation = 0): number {
        const n = this.graph.createNewEmptyJoint(
            point(position),
            point(tangent),
            elevation
        );
        this.done('create_joint', [position, tangent, elevation], n);
        return n;
    }

    /** Returns the new segment's number, or null if refused. */
    connect(
        a: number,
        b: number,
        controls?: XY[],
        gauge = 1.067
    ): number | null {
        const start = this.graph.getJoint(a);
        const end = this.graph.getJoint(b);
        if (start !== null && end !== null) {
            const [p, q] = [xy(start.position), xy(end.position)];
            // D8: loops and zero-length track
            if (a === b || apart(p, q) <= 0.001) return null;
            controls ??= [[(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]];
        }
        controls ??= [[0, 0]];
        const args = [a, b, controls, gauge];
        if (!this.graph.connectJoints(a, b, controls.map(point), gauge)) {
            this.refused('connect_joints', args);
            return null;
        }
        const laid = this.graph.getJoint(a)!.connections.get(b)!;
        this.done('connect_joints', args, laid);
        return laid;
    }

    /** Two new joints along `from` to `control` to `to`, and the track. */
    lay(
        from: XY,
        to: XY,
        elevation = 0,
        control: XY = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
    ): { a: number; b: number; segment: number } {
        const toward = (a: XY, b: XY): XY => {
            const length = apart(a, b);
            return [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
        };
        const a = this.joint(from, toward(from, control), elevation);
        const b = this.joint(to, toward(control, to), elevation);
        return { a, b, segment: this.connect(a, b, [control])! };
    }

    /** Returns the new joint's number, or null if refused. */
    split(segment: number, t: number): number | null {
        const found = this.segment(segment);
        if (found !== null) {
            // D5: the ends, and within 1 mm of them
            const at = xy(found.curve.get(t));
            const nearEnd = [0, 1].some(
                end => apart(at, xy(found.curve.get(end))) <= 0.001
            );
            if (!(t > 0 && t < 1) || nearEnd) return null;
        }
        const joint = this.graph.insertJointIntoTrackSegmentUsingTrackNumber(
            segment,
            t
        );
        if (joint === null) this.refused('split_segment', [segment, t]);
        else this.done('split_segment', [segment, t], joint);
        return joint;
    }

    remove(segment: number): void {
        this.graph.removeTrackSegment(segment);
        if (this.events.length === 0) {
            this.refused('remove_segment', [segment]);
        } else {
            this.done('remove_segment', [segment]);
        }
    }

    height(joint: number, metres: number): void {
        const reason = this.graph.setJointElevation(joint, metres);
        const args = [joint, metres];
        if (reason === null) this.done('set_joint_elevation', args);
        else this.refused('set_joint_elevation', args, reason);
    }

    protect(segment: number, on = true): void {
        if (on) this.protectedSegments.add(segment);
        else this.protectedSegments.delete(segment);
        this.done('set_segment_protected', [segment, on]);
    }

    newStyle(style: Partial<SegmentStyle>): void {
        const raw = { ...this.graph.newSegmentStyle, ...style };
        this.graph.setNewSegmentStyle(style);
        this.style = { ...this.graph.newSegmentStyle };
        this.done('set_new_segment_style', [raw]);
    }

    projectionBuffer(metres: number): void {
        this.buffer = metres;
        this.graph.projectionBuffer = metres;
        this.done('set_projection_buffer', [metres]);
    }

    /** TypeScript has no `clear`, so this is a new graph with the settings. */
    clear(): void {
        this.fresh();
        this.events.push(['replaced']);
        this.done('clear', []);
    }

    async load(data = asJson(this.graph.serialize())): Promise<void> {
        await this.graph.loadFromSerializedData(asJson(data), {
            yieldToFrame: async () => {},
        });
        // The core reports one change in place of one per segment.
        this.events = [['replaced']];
        this.done('load_json', [data]);
    }

    /** Left out when TypeScript's sampling error could decide the answer. */
    project(p: XY): void {
        const result = this.graph.project(point(p));
        let hit: unknown = null;
        let slack: Slack | undefined;
        if (result.hit && result.hitType === 'joint') {
            hit = {
                type: 'joint',
                number: result.jointNumber,
                point: xy(result.projectionPoint),
                tangent: xy(result.tangent),
                curvature: result.curvature,
                trackEnd: result.endingJoint,
            };
        } else {
            const found = result.hit ? result : null;
            const expected = this.besideSegment(p, found?.curve);
            if (expected === undefined) {
                pointers.tooClose++;
                return;
            }
            const kind = found?.hitType ?? null;
            const wanted = expected?.type ?? null;
            if (
                kind !== wanted ||
                (found !== null && found.curve !== expected!.number)
            ) {
                throw new Error(
                    `${this.name}: at ${p} TypeScript found ${kind} ` +
                        `${found?.curve}, the recorder ${wanted} ` +
                        `${expected?.number}`
                );
            }
            if (
                found !== null &&
                apart(xy(found.projectionPoint), expected!.point) > 0.08
            ) {
                pointers.disagreed++;
                return;
            }
            if (found !== null) {
                const { elevation, curveIsSloped } = found.elevation;
                // D10: TypeScript reports another segment's height.
                const own = expected!.elevation;
                if (
                    Math.abs(elevation - own) > 0.05 ||
                    curveIsSloped !== expected!.sloped
                ) {
                    pointers.otherHeight++;
                    return;
                }
                hit = {
                    type: found.hitType,
                    number: found.curve,
                    point: xy(found.projectionPoint),
                    elevation,
                    sloped: curveIsSloped,
                    t: found.atT,
                    tangent: xy(found.tangent),
                    curvature: found.curvature,
                };
                const { curve } = this.segment(found.curve)!;
                const speed = Math.hypot(...xy(curve.derivative(found.atT)));
                const near = slackAt(
                    curve,
                    found.atT,
                    PROJECTION_MARGIN,
                    found.hitType === 'edge'
                );
                // Near a cusp, where they could be almost anything. A curve
                // hit's tangent has a length, so its share of that is what
                // counts.
                const size = Math.hypot(...xy(found.tangent));
                if (
                    near.curvature > 1 ||
                    Math.max(...near.tangent) > 0.5 * size
                ) {
                    pointers.tooSlack++;
                    return;
                }
                slack = {
                    'result.ok.t': PROJECTION_MARGIN / speed,
                    'result.ok.tangent[0]': near.tangent[0],
                    'result.ok.tangent[1]': near.tangent[1],
                    'result.ok.curvature': near.curvature,
                };
            }
        }
        pointers.recorded++;
        this.done('project', [p], hit, slack);
    }

    /**
     * The curve or edge hit worked out from accurate projections, or undefined
     * if a margin is too small to hold TypeScript to it. Of tracks on top of
     * each other, which only the search order separates, it takes `taken`.
     */
    private besideSegment(p: XY, taken?: number) {
        const style = this.graph.newSegmentStyle;
        const candidates = this.segments().map(number => {
            const segment = this.segment(number)!;
            const { curve, gauge, elevation } = segment;
            const t = nearestT(curve, p);
            const on = xy(curve.get(t));
            const width = segment.bedWidth ?? gauge;
            const offset = width / 2 + (style.bed ? style.bedWidth : gauge) / 2;
            return {
                number,
                curve,
                t,
                on,
                away: apart(p, on),
                curveReach: gauge / 2,
                edgeReach: offset + this.graph.projectionBuffer,
                offset,
                elevation: elevation.from + (elevation.to - elevation.from) * t,
                sloped: elevation.from !== elevation.to,
                shape: JSON.stringify(curve.getControlPoints()),
            };
        });
        type Candidate = (typeof candidates)[number];
        const nearest = (list: Candidate[]) => {
            const rank = (c: Candidate) => (c.number === taken ? 0 : 1);
            const [first, second] = list.sort(
                (a, b) => a.away - b.away || rank(a) - rank(b)
            );
            // Tracks on top of each other tie exactly on both sides.
            const even =
                second !== undefined &&
                second.away - first!.away < PROJECTION_MARGIN &&
                second.shape !== first!.shape;
            return even ? undefined : (first ?? null);
        };
        const unsure = candidates.some(
            c =>
                c.curve.fullLength > LONGEST ||
                // D2: TypeScript looks no further than 10 m.
                c.edgeReach > 10 ||
                Math.abs(c.away - c.curveReach) < PROJECTION_MARGIN ||
                Math.abs(c.away - c.edgeReach) < PROJECTION_MARGIN
        );
        if (unsure) return undefined;

        const curve = nearest(candidates.filter(c => c.away < c.curveReach));
        if (curve === undefined) return undefined;
        if (curve !== null) {
            return { type: 'curve', point: curve.on, ...curveFields(curve) };
        }
        const edge = nearest(
            candidates.filter(
                c => c.away > c.curveReach && c.away < c.edgeReach
            )
        );
        if (edge === undefined || edge === null) return edge;
        const d = edge.curve.derivative(edge.t);
        const length = Math.hypot(d.x, d.y);
        const side =
            d.x * (p[1] - edge.on[1]) - d.y * (p[0] - edge.on[0]) < 0 ? -1 : 1;
        const offset = (side * edge.offset) / length;
        const beside: XY = [
            edge.on[0] - d.y * offset,
            edge.on[1] + d.x * offset,
        ];
        return { type: 'edge', point: beside, ...curveFields(edge) };
    }

    crossings(segment: number): void {
        const found = this.graph.trackCurveManager
            .getCrossings(segment)
            .map(c => [c.otherSegment, c.t, c.otherT]);
        this.done('crossings', [segment], found);
    }

    /** A pointer at `t` of a segment, `away` metres to the side. */
    projectBeside(segment: number, t: number, away: number): void {
        const { curve } = this.segment(segment)!;
        const [p, d] = [curve.get(t), curve.derivative(t)];
        const scale = away / (Math.hypot(d.x, d.y) || 1);
        this.project([p.x - d.y * scale, p.y + d.x * scale]);
    }

    /** Pointers on, beside and past every segment, and every crossing. */
    look(): void {
        for (const n of this.segments()) {
            for (const away of [0, 0.3, -0.8, 1.4, 3]) {
                this.projectBeside(n, 0.31, away);
            }
            const { curve } = this.segment(n)!;
            const end = curve.get(1);
            this.project([end.x + 0.2, end.y + 0.1]);
            this.crossings(n);
        }
        this.project([-500, -500]);
    }
}

const curveFields = (c: {
    number: number;
    elevation: number;
    sloped: boolean;
}) => ({ number: c.number, elevation: c.elevation, sloped: c.sloped });

/** One script for each rule and method, by name. */
const SCRIPTS: Record<string, (s: Session) => void | Promise<void>> = {
    'lay and extend': s => {
        const { b } = s.lay([0, 0], [60, 0]);
        const c = s.joint([120, 30], [1, 0]);
        s.connect(b, c, [[90, 0]]);
        const d = s.joint([160, 30]);
        s.connect(c, d);
        s.look();
    },
    'laid against the tangents': s => {
        const a = s.joint([0, 0]);
        const b = s.joint([60, 0]);
        s.connect(b, a);
        const c = s.joint([120, 0], [-1, 0]);
        s.connect(b, c);
        const d = s.joint([0, 40], [-1, 0]);
        s.connect(a, d, [
            [-30, 0],
            [-30, 40],
        ]);
        s.look();
    },
    'switch keeps its single side': s => {
        const stem = s.lay([0, 0], [60, 0]);
        const straight = s.joint([120, 0]);
        const turned = s.joint([120, 20]);
        const first = s.connect(stem.b, straight, [[90, 0]])!;
        const second = s.connect(stem.b, turned, [[90, 0]])!;
        s.look();
        s.remove(stem.segment);
        s.remove(first);
        s.remove(stem.segment);
        s.remove(second);
        s.look();
    },
    'two joints have one segment': s => {
        const { a, b } = s.lay([0, 0], [60, 0]);
        s.connect(a, b, [[30, 20]]);
        s.connect(b, a, [[30, -20]]);
        s.connect(a, 99);
        s.connect(99, b);
    },
    'split flat track': s => {
        const { segment } = s.lay([0, 0], [90, 0], 0, [45, 30]);
        const joint = s.split(segment, 0.4)!;
        s.look();
        const branch = s.joint([80, 60], [0.6, 0.8]);
        s.connect(joint, branch, [[55, 25]]);
        const reversed = s.joint([0, 80], [-1, 0]);
        const other = s.joint([80, 80], [-1, 0]);
        const against = s.connect(reversed, other)!;
        s.split(against, 0.5);
        s.look();
    },
    'split refusals': s => {
        s.split(0, 0.5);
        const flat = s.lay([0, 0], [60, 0]);
        s.protect(flat.segment);
        s.split(flat.segment, 0.5);
        s.protect(flat.segment, false);
        s.height(flat.b, 3);
        s.split(flat.segment, 0.5);
        s.split(99, 0.5);
    },
    'split with every number in use': s => {
        for (let i = 0; i < 10; i++) s.lay([0, i * 20], [60, i * 20]);
        const old = s.segments()[4]!;
        const joint = s.split(old, 0.5)!;
        if (
            !s.graph
                .getJoint(joint)!
                .connections.values()
                .some(n => n === old)
        ) {
            throw new Error('the split did not reuse the old number');
        }
        s.look();
    },
    'numbers are reused oldest first': s => {
        const laid = [0, 1, 2, 3].map(i => s.lay([0, i * 20], [60, i * 20]));
        s.remove(laid[2]!.segment);
        s.remove(laid[0]!.segment);
        s.remove(99);
        for (let i = 4; i < 9; i++) s.lay([0, i * 20], [60, i * 20]);
        s.look();
    },
    'protected track stays': s => {
        const { a, segment } = s.lay([0, 0], [60, 0]);
        s.protect(segment);
        s.remove(segment);
        s.height(a, 2);
        s.height(a, 0);
        s.protect(segment, false);
        s.height(a, 2);
        s.remove(segment);
    },
    'joint heights': s => {
        const { a, b } = s.lay([0, 0], [60, 0]);
        const c = s.joint([90, 40], [1, 0], 1.005);
        s.connect(b, c);
        s.joint([0, 50], [1, 0], -0.004);
        s.height(b, 4.567);
        s.height(b, 4.57);
        s.height(a, -200);
        s.height(a, 200.004);
        s.height(a, 200.005);
        s.height(99, 1);
        s.look();
    },
    'sloped track over flat track': s => {
        s.lay([0, 0], [80, 0]);
        s.lay([0, 30], [80, 30]);
        const ramp = s.lay([20, -30], [60, 60]);
        s.height(ramp.b, 8);
        s.lay([10, 50], [70, -20], 5);
        const over = s.lay([40, -20], [40, 60]);
        s.height(over.a, -6);
        s.height(ramp.a, 8);
        s.height(ramp.b, 0);
        s.look();
    },
    'sloped track from a junction': s => {
        const stem = s.lay([0, 0], [40, 0]);
        s.lay([0, 20], [80, -20]);
        const end = s.joint([80, 20], [1, 0], 6);
        s.connect(stem.b, end, [[60, -30]]);
        s.height(stem.b, 3);
        s.look();
    },
    'crossings do not connect': s => {
        const flat = s.lay([0, 0], [80, 0]);
        const across = s.lay([40, -40], [40, 40]);
        s.lay([0, -20], [80, 20]);
        s.lay([0, 10], [80, 10], 0, [40, -25]);
        const onward = s.joint([160, 0]);
        s.connect(flat.b, onward);
        s.crossings(99);
        s.look();
        s.remove(across.segment);
        s.look();
    },
    'height changes reorder searches': s => {
        s.lay([30, -20], [50, 20]);
        const first = s.lay([0, 0], [80, 0]);
        s.lay([0, 0], [80, 0]);
        const third = s.lay([0, 0], [80, 0]);
        const look = () => {
            s.crossings(0);
            s.projectBeside(first.segment, 0.2, 0.3);
            s.projectBeside(first.segment, 0.2, 1.2);
        };
        look();
        for (const [joint, height] of [
            [first.a, 5],
            [first.a, 0],
            [third.b, 2],
            [third.b, 0],
            [first.b, 1],
            [first.b, 0],
        ] as const) {
            s.height(joint, height);
            look();
        }
    },
    'styles other than the default': s => {
        s.newStyle({
            trackStyle: 'slab',
            electrified: true,
            catenarySide: -1,
            bed: true,
            bedWidth: 5,
            lineStyle: { preset: 'bridge', color: 0xff8800, width: 20 },
        });
        const { segment } = s.lay([0, 0], [60, 0]);
        s.lay([0, 7], [60, 7], 0, [30, 9]);
        s.split(segment, 0.5);
        s.look();
        s.newStyle({ bed: false, lineStyle: { pattern: 'dotted' } });
        s.lay([0, 25], [60, 25]);
        s.newStyle({ bed: true, bedWidth: 0.2, lineStyle: {} });
        s.lay([0, 40], [60, 40]);
        s.look();
    },
    'projection buffer': s => {
        const { segment } = s.lay([0, 0], [60, 0]);
        for (const buffer of [0, 2.5, -1]) {
            s.projectionBuffer(buffer);
            for (const away of [0.3, 0.8, 1.3, 2, 3]) {
                s.projectBeside(segment, 0.6, away);
            }
            s.project([60.4, 0.2]);
            s.project([61.9, 0.2]);
        }
    },
    'save and load, then lay': async s => {
        const laid = [0, 1, 2, 3, 4, 5].map(i =>
            s.lay([0, i * 15], [60, i * 15])
        );
        s.lay([20, -20], [40, 90], 4);
        s.remove(laid[4]!.segment);
        s.remove(laid[1]!.segment);
        await s.load();
        s.look();
        s.lay([80, 0], [120, 0]);
        s.lay([80, 20], [120, 20]);
        s.split(laid[2]!.segment, 0.5);
        await s.load();
        for (let i = 0; i < 8; i++) s.lay([140, i * 15], [200, i * 15]);
        s.look();
    },
    'load into a new graph, then lay': async s => {
        const first = s.lay([0, 0], [60, 0]);
        s.lay([0, 20], [60, 20]);
        s.remove(first.segment);
        const saved = asJson(s.graph.serialize());
        s.clear();
        await s.load(saved);
        s.lay([0, 40], [60, 40]);
        s.lay([0, 60], [60, 60]);
    },
    'clear keeps the settings': s => {
        s.newStyle({ bed: true, bedWidth: 4 });
        s.lay([0, 0], [60, 0]);
        s.clear();
        s.lay([0, 0], [60, 0]);
        s.look();
    },
    'banana scene': async s => {
        const { track } = levelsToMetres({
            track: fixture.tracks,
            stations: [],
        } as never) as { track: ReturnType<TrackGraph['serialize']> };
        await s.load(track);
        for (const n of s.segments()) s.crossings(n);
        const flat = s.segments().filter(n => {
            const { elevation } = s.segment(n)!;
            return elevation.from === elevation.to;
        });
        s.split(flat[0]!, 0.5);
        s.lay([0, 60], [60, 90]);
        s.remove(s.segments()[1]!);
        s.height(s.joints()[0]!, 3);
        await s.load();
        s.lay([0, -60], [60, -90]);
    },
};

/** A short session of edits and searches chosen by the seed. */
async function randomSession(seed: number): Promise<Session> {
    const random = seeded(seed);
    const between = (min: number, max: number) => min + random() * (max - min);
    const s = new Session(`seed ${seed}`);
    const pick = (numbers: number[]) =>
        random() < 0.03
            ? 99
            : (numbers[Math.floor(random() * numbers.length)] ?? 99);
    // Fewer joints than laying needs would leave most connections refused.
    const end = () => {
        const bare = s
            .joints()
            .filter(n => s.graph.getJoint(n)!.connections.size === 0);
        return pick(bare.length > 0 && random() < 0.6 ? bare : s.joints());
    };
    const height = () =>
        random() < 0.6 ? 0 : Math.round(between(-500, 1000)) / 77;

    const edit = async () => {
        const roll = random();
        if (s.joints().length < 2 || roll < 0.3) {
            const angle = between(0, 7);
            s.joint(
                [between(0, 80), between(0, 80)],
                [Math.cos(angle), Math.sin(angle)],
                height()
            );
        } else if (roll < 0.6) {
            const [a, b] = [end(), end()];
            const p = s.graph.getJoint(a)?.position;
            const q = s.graph.getJoint(b)?.position;
            const count = random() < 0.5 ? 1 : 2;
            const controls = Array.from({ length: count }, (_, i): XY => {
                const along = (i + 1) / (count + 1);
                const [from, to] = [p ?? { x: 0, y: 0 }, q ?? { x: 9, y: 9 }];
                return [
                    from.x + (to.x - from.x) * along + between(-15, 15),
                    from.y + (to.y - from.y) * along + between(-15, 15),
                ];
            });
            const long =
                p !== undefined &&
                q !== undefined &&
                bcurve([xy(p), ...controls, xy(q)]).fullLength > LONGEST;
            if (!long) {
                s.connect(a, b, controls, random() < 0.7 ? 1.067 : 1.435);
            }
        } else if (roll < 0.79) {
            // Mostly refusals until there is track to work on.
            if (s.segments().length === 0 && random() < 0.9) return;
            const segment = pick(s.segments());
            if (roll < 0.71) s.split(segment, between(0.05, 0.95));
            else s.remove(segment);
        } else if (roll < 0.87) {
            const metres = random() < 0.95 ? height() : 250;
            s.height(pick(s.joints()), metres);
        } else if (roll < 0.91) {
            s.protect(pick(s.segments()), random() < 0.7);
        } else if (roll < 0.95) {
            s.newStyle({
                bed: random() < 0.7,
                bedWidth: between(1, 6),
                electrified: random() < 0.5,
            });
        } else if (roll < 0.96) {
            s.projectionBuffer(between(0, 2));
        } else if (roll < 0.985) {
            await s.load();
        } else if (roll < 0.995) {
            const saved = asJson(s.graph.serialize());
            s.clear();
            await s.load(saved);
        } else {
            s.clear();
        }
    };

    const search = () => {
        const segment = pick(s.segments());
        if (s.segment(segment) !== null && random() < 0.4) {
            s.projectBeside(segment, random(), between(-3.5, 3.5));
        }
        const joint = s.graph.getJoint(pick(s.joints()));
        if (joint !== null && random() < 0.1) {
            const { x, y } = joint.position;
            s.project([x + between(-2, 2), y + between(-2, 2)]);
        }
        if (random() < 0.15) s.crossings(segment);
    };

    for (let step = 0; step < 20;) {
        const before = s.steps.length;
        await edit();
        // A choice that fell under a deliberate difference was not made.
        if (s.steps.length > before) {
            step++;
            search();
        }
    }
    return s;
}

export async function recordSessions() {
    // TypeScript warns on each refusal and logs each time storage grows.
    const { info, warn } = console;
    console.info = console.warn = () => {};
    try {
        const scripted: Session[] = [];
        for (const [name, script] of Object.entries(SCRIPTS)) {
            const session = new Session(name);
            await script(session);
            scripted.push(session);
        }
        const all = [...scripted];
        for (let seed = 1; seed <= 300; seed++) {
            all.push(await randomSession(seed));
        }
        return {
            sessions: all.map(({ name, steps }) => ({
                name,
                tolerance: 1e-6,
                steps,
            })),
            saves: scripted.map(({ name, graph }) => ({
                name,
                json: JSON.stringify(graph.serialize()),
            })),
        };
    } finally {
        console.info = info;
        console.warn = warn;
    }
}
