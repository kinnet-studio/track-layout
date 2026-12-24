import { BCurve } from '@ue-too/curve';

import { CurveCreationEngine } from '../../../src/editing/curve-engine.js';
import {
    PreviewCurveCalculator,
    type PreviewCurveResult,
} from '../../../src/editing/new-joint.js';
import type { CurveRefusal, NewJointType } from '../../../src/editing/types.js';
import { Session, type Slack, slackAt } from './graph.js';
import { SCRIPTS, TYPES, pairSessions } from './laying-scripts.js';
import { type XY, apart, point, seeded, xy } from './shared.js';

/** For random sessions, whose projection is the accurate one. */
const ACCURATE = 0.002;
/**
 * For scripted sessions. They keep TypeScript's own projection, but point where
 * its sampling is exact, so nothing has to be allowed for it.
 */
export const EXACT = 1e-6;

/** What a commit came to; `cancelled` if only the core would have refused. */
export type Outcome = 'laid' | 'cancelled' | CurveRefusal;

type Hovers = [start: string, end: string];

/** What the sessions reached, so that a gap in them is an error. */
const covered = {
    pairs: new Set<string>(),
    refusals: new Set<string>(),
    shapes: new Set<string>(),
    commits: 0,
    laid: 0,
    cancelled: 0,
};

/** Which of the preview's branches for a snapped end this curvature takes. */
const band = (curvature: number, sharp: number) => {
    const bend = Math.abs(curvature);
    return bend <= 0.001 ? 'flat' : bend <= sharp ? 'bent' : 'sharp';
};

/**
 * A TypeScript drawing tool on the session's graph. A call to the tool records
 * what it then holds: both hovers, the preview and the settings.
 */
export class Laying extends Session {
    private engine: CurveCreationEngine;
    private straight = false;

    constructor(
        name: string,
        readonly tolerance: number
    ) {
        super(name);
        this.engine = new CurveCreationEngine(this.graph, p => p);
    }

    /** The tool's fields that TypeScript keeps to itself. */
    private get held() {
        return this.engine as unknown as {
            _currentJointElevation: number | null;
            _previewCurveGauge: number;
            _elevationStep: number;
        };
    }

    private hovered(hover: NewJointType | null, key: string, slack: Slack) {
        if (hover === null) return null;
        const { type, elevation } = hover;
        const at = { type, point: xy(hover.position), elevation };
        switch (hover.type) {
            case 'new':
                return at;
            case 'extendingTrack':
            case 'branchJoint': {
                const { jointNumber, tangent, curvature } = hover.constraint;
                // D7: TypeScript would give the joint the tool's height.
                const own = this.graph.getJoint(jointNumber)!.elevation;
                if (elevation !== own) {
                    throw new Error(
                        `${this.name}: the tool is at ${elevation} m on a ` +
                            `joint at ${own} m`
                    );
                }
                slack[`result.ok.${key}.curvature`] = this.tolerance / 100;
                return {
                    ...at,
                    joint: jointNumber,
                    tangent: xy(tangent),
                    curvature,
                };
            }
            default: {
                const found = hover.constraint;
                const { curve } = this.segment(found.curve)!;
                const near = slackAt(
                    curve,
                    found.atT,
                    this.tolerance,
                    hover.type === 'contrained'
                );
                const path = `result.ok.${key}`;
                slack[`${path}.t`] = this.tolerance / curve.fullLength;
                slack[`${path}.tangent[0]`] = near.tangent[0];
                slack[`${path}.tangent[1]`] = near.tangent[1];
                slack[`${path}.curvature`] = near.curvature;
                return {
                    ...at,
                    segment: found.curve,
                    t: found.atT,
                    tangent: xy(found.tangent),
                    curvature: found.curvature,
                    sloped: found.elevation.curveIsSloped,
                };
            }
        }
    }

    private tool(op: string, args: unknown[]): void {
        const slack: Slack = {};
        const curve = this.engine.previewCurve;
        const preview = curve && {
            controls: curve.curve.getControlPoints().map(xy),
            reversed: curve.previewStartAndEndSwitched,
            from: curve.elevation.from,
            to: curve.elevation.to,
            gradient: this.engine.previewGradient,
        };
        // D12: the core shows no such preview.
        if (preview?.controls.flat().some(v => !Number.isFinite(v))) {
            throw new Error(`${this.name}: the preview is not finite`);
        }
        this.done(
            op,
            args,
            {
                start: this.hovered(
                    this.engine.newStartJointType,
                    'start',
                    slack
                ),
                end: this.hovered(this.engine.newEndJointType, 'end', slack),
                preview,
                tension: this.engine.currentTension,
                straightLine: this.straight,
                gauge: this.held._previewCurveGauge,
                elevation: this.held._currentJointElevation ?? 0,
                elevationStep: this.held._elevationStep,
            },
            slack
        );
    }

    hoverStart(p: XY): void {
        // D13: the core drops the end; TypeScript would keep it.
        if (this.engine.newEndJointType !== null) this.cancel();
        this.engine.hoverForStartingPoint(point(p));
        this.tool('hover_start', [p]);
    }

    hoverEnd(p: XY): void {
        this.engine.hoveringForEndJoint(point(p));
        this.tool('hover_end', [p]);
    }

    cancel(): void {
        this.engine.cancelCurrentCurve();
        this.tool('cancel', []);
    }

    tension(direction: 1 | -1): void {
        if (direction === 1) this.engine.bumpTension();
        else this.engine.lowerTension();
        this.tool('set_tension', [this.engine.currentTension]);
    }

    toggleStraightLine(): void {
        this.engine.toggleStraightLine();
        this.straight = !this.straight;
        this.tool('set_straight_line', [this.straight]);
    }

    flipStart(): void {
        this.engine.flipStartTangent();
        this.tool('flip_start_tangent', []);
    }

    flipEnd(): void {
        this.engine.flipEndTangent();
        this.tool('flip_end_tangent', []);
    }

    gauge(metres: number): void {
        this.engine.setCurrentGauge(metres);
        this.tool('set_gauge', [metres]);
    }

    elevation(metres: number): void {
        this.engine.setCurrentJointElevation(metres);
        this.tool('set_elevation', [metres]);
    }

    elevationStep(metres: number): void {
        this.engine.setElevationStep(metres);
        this.tool('set_elevation_step', [metres]);
    }

    raise(): void {
        this.step('raise');
    }

    lower(): void {
        this.step('lower');
    }

    private step(op: 'raise' | 'lower'): void {
        const start = this.engine.newStartJointType;
        const end = this.engine.newEndJointType;
        const branch = start?.type.startsWith('branch') ?? false;
        const moved = end ?? start;
        // TypeScript moves a hover on existing track too (D7 for a joint);
        // the core leaves its height alone.
        if (
            !branch &&
            moved !== null &&
            moved.type !== 'new' &&
            moved.type !== 'contrained'
        ) {
            throw new Error(`${this.name}: ${op} would move ${moved.type}`);
        }
        const which = end === null ? 'Start' : 'End';
        this.engine[
            `${op === 'raise' ? 'bump' : 'lower'}${which}JointElevation`
        ]();
        this.tool(op, []);
    }

    /** Whether the core would refuse for a reason TypeScript doesn't have. */
    private onlyTheCoreRefuses(): boolean {
        const start = this.engine.newStartJointType;
        const end = this.engine.newEndJointType;
        const preview = this.engine.previewCurve;
        if (start === null || end === null || preview === null) return false;
        const controls = preview.curve.getControlPoints();
        const last =
            end.type !== 'new'
                ? end.position
                : preview.previewStartAndEndSwitched
                  ? controls[0]!
                  : controls[controls.length - 1]!;
        const joint = (hover: NewJointType) =>
            hover.type === 'extendingTrack' || hover.type === 'branchJoint'
                ? hover.constraint.jointNumber
                : null;
        // D8: a loop, or no length
        if (
            (joint(start) !== null && joint(start) === joint(end)) ||
            apart(xy(start.position), xy(last)) <= 0.001
        ) {
            return true;
        }
        // D5: a split within 1 mm of an end
        return [start, end].some(hover => {
            if (hover.type !== 'branchCurve') return false;
            const { curve } = this.segment(hover.constraint.curve)!;
            return [0, 1].some(
                t => apart(xy(curve.get(t)), xy(hover.position)) <= 0.001
            );
        });
    }

    /** A commit that must come to this, so a script tests what it means to. */
    commits(expected: Outcome): void {
        const outcome = this.commit();
        if (outcome !== expected) {
            throw new Error(
                `${this.name}: step ${this.steps.length - 1} gave ` +
                    `${outcome}, not ${expected}`
            );
        }
    }

    /** Throws unless both ends are at one height. */
    level(): void {
        const from = this.engine.newStartJointType?.elevation;
        const to = this.engine.newEndJointType?.elevation;
        if (from === undefined || from !== to) {
            throw new Error(`${this.name}: the ends are at ${from} and ${to}`);
        }
    }

    commit(): Outcome {
        if (this.onlyTheCoreRefuses()) {
            covered.cancelled++;
            this.cancel();
            return 'cancelled';
        }
        const start = this.engine.newStartJointType;
        const end = this.engine.newEndJointType;
        const hovers: Hovers | null =
            start && end ? [start.type, end.type] : null;
        const shape = this.shape();
        const lengths = new Map(
            this.segments().map(n => [n, this.segment(n)!.curve.fullLength])
        );
        const before = JSON.stringify(this.graph.serialize());

        const endPoint = this.engine.endCurve();
        covered.commits++;
        if (hovers !== null) covered.pairs.add(hovers.join(' to '));
        if (endPoint === null) {
            const reason = this.engine.lastCurveRefusal!;
            // D9: only a stale hover could get here, or a half-done lay.
            if (
                reason === 'graphRefused' ||
                before !== JSON.stringify(this.graph.serialize())
            ) {
                throw new Error(`${this.name}: ${reason} is not the core's`);
            }
            covered.refusals.add(reason);
            this.refused('commit', [], reason);
            return reason;
        }
        covered.laid++;
        if (hovers !== null) covered.shapes.add(`laid ${hovers.join(' to ')}`);
        if (shape !== null) covered.shapes.add(shape);
        const events = this.events as [string, unknown][];
        const slack: Slack = {};
        events.forEach(([kind, info], i) => {
            if (kind !== 'split') return;
            const { oldSegmentNumber } = info as { oldSegmentNumber: number };
            slack[`events[${i}][1].splitT`] =
                this.tolerance / lengths.get(oldSegmentNumber)!;
        });
        const segment = events
            .filter(([kind]) => kind === 'add')
            .at(-1)![1] as number;
        const { t0Joint, t1Joint } = this.segment(segment)!;
        this.done(
            'commit',
            [],
            {
                segment,
                startJoint: t0Joint,
                endJoint: t1Joint,
                endPoint: xy(endPoint),
            },
            slack
        );
        return 'laid';
    }

    /** The preview's kind, and the curvature branches that shaped it. */
    private shape(): string | null {
        const start = this.engine.newStartJointType;
        const end = this.engine.newEndJointType;
        if (start === null || end === null) return null;
        if (this.straight) {
            return `straight line${end.type === 'new' ? '' : ' to track'}`;
        }
        const bend = (hover: NewJointType, sharp: number) =>
            hover.type === 'new'
                ? null
                : band(hover.constraint.curvature, sharp);
        if (start.type === 'new' || end.type === 'new') {
            const found = bend(start, 0.01) ?? bend(end, 0.01);
            return found && `quadratic ${found}`;
        }
        return `cubic ${bend(start, 0.02)} ${bend(end, 0.02)}`;
    }

    /** A pointer at `t` of a segment, `away` metres to its left. */
    beside(segment: number, t: number, away = 0): XY {
        const { curve } = this.segment(segment)!;
        const [p, d] = [curve.get(t), curve.derivative(t)];
        const scale = away / Math.hypot(d.x, d.y);
        return [p.x - d.y * scale, p.y + d.x * scale];
    }

    near(joint: number): XY {
        const [x, y] = xy(this.graph.getJoint(joint)!.position);
        return [x + 0.05, y + 0.02];
    }
}

/**
 * TypeScript's projection as the core does it: the same 500 samples, then a
 * search that goes on to within 0.5 mm along the curve.
 */
function accurateProjection(this: BCurve, p: { x: number; y: number }) {
    let [bestAway, bestT] = [Infinity, 0];
    const away = (t: number) => {
        const q = this.get(t);
        const found = Math.hypot(q.x - p.x, q.y - p.y);
        if (found < bestAway || (found === bestAway && t < bestT)) {
            [bestAway, bestT] = [found, t];
        }
        return found;
    };
    let [nearest, index] = [Infinity, 0];
    for (let i = 0; i <= 500; i++) {
        const d = away(i / 500);
        if (d < nearest) [nearest, index] = [d, i];
    }
    const points = this.getControlPoints();
    const degree = points.length - 1;
    const speed = Math.max(
        ...points
            .slice(1)
            .map(
                (q, i) =>
                    degree * Math.hypot(q.x - points[i]!.x, q.y - points[i]!.y)
            )
    );
    const ratio = (Math.sqrt(5) - 1) / 2;
    let low = Math.max(0, index - 1) / 500;
    let high = Math.min(500, index + 1) / 500;
    let [left, right] = [
        high - ratio * (high - low),
        low + ratio * (high - low),
    ];
    let [atLeft, atRight] = [away(left), away(right)];
    for (let i = 0; i < 80 && !((high - low) * speed < 0.0005); i++) {
        if (atLeft <= atRight) {
            high = right;
            [right, atRight] = [left, atLeft];
            left = high - ratio * (high - low);
            atLeft = away(left);
        } else {
            low = left;
            [left, atLeft] = [right, atRight];
            right = low + ratio * (high - low);
            atRight = away(right);
        }
    }
    return { projection: this.get(bestT), tVal: bestT };
}

/**
 * The largest curvature of a cubic at 101 places, or infinite if it turns back
 * between two of them.
 */
function sharpestBend({ cps }: PreviewCurveResult): number {
    const [a, b, c, d] = cps.map(xy) as [XY, XY, XY, XY];
    let sharpest = 0;
    let before: number[] | null = null;
    for (let i = 0; i <= 100; i++) {
        const [t, u] = [i / 100, 1 - i / 100];
        const first = [0, 1].map(
            k =>
                3 * u * u * (b[k]! - a[k]!) +
                6 * u * t * (c[k]! - b[k]!) +
                3 * t * t * (d[k]! - c[k]!)
        );
        const second = [0, 1].map(
            k =>
                6 * u * (c[k]! - 2 * b[k]! + a[k]!) +
                6 * t * (d[k]! - 2 * c[k]! + b[k]!)
        );
        const bend =
            Math.abs(first[0]! * second[1]! - first[1]! * second[0]!) /
            Math.hypot(...first) ** 3;
        const along: number =
            before === null
                ? 1
                : before[0]! * first[0]! + before[1]! * first[1]!;
        if (Number.isNaN(bend) || along < 0) return Infinity;
        sharpest = Math.max(sharpest, bend);
        before = first;
    }
    return sharpest;
}

/**
 * D14: between two pieces of track, TypeScript's preview with the end reached
 * in the direction that makes the gentler curve, as the core does it.
 */
const { getPreviewCurve } = PreviewCurveCalculator.prototype;
function gentlerPreview(
    this: PreviewCurveCalculator,
    start: NewJointType,
    end: NewJointType
): PreviewCurveResult {
    const flips = this as unknown as {
        _previewStartTangentFlipped: boolean;
        _previewEndTangentFlipped: boolean;
        _extendAsStraightLine: boolean;
    };
    if (
        flips._extendAsStraightLine ||
        start.type === 'new' ||
        end.type === 'new' ||
        end.type === 'extendingTrack'
    ) {
        return getPreviewCurve.call(this, start, end);
    }
    const { _previewStartTangentFlipped, _previewEndTangentFlipped } = flips;
    const reach = (flipped: boolean) => {
        // The start's flip may be used up by each call.
        flips._previewStartTangentFlipped = _previewStartTangentFlipped;
        flips._previewEndTangentFlipped = flipped;
        return getPreviewCurve.call(this, start, end);
    };
    const drawn = sharpestBend(reach(false));
    const turned = sharpestBend(reach(true));
    const limit = drawn * 0.999;
    if (
        (turned === 0 && drawn === 0) ||
        Math.abs(turned - limit) < 1e-4 * limit
    ) {
        throw new Error('two curves too alike to be sure which the core takes');
    }
    const turn = turned < limit;
    covered.shapes.add(turn ? 'end turned' : 'end as drawn');
    const chosen = reach(turn !== _previewEndTangentFlipped);
    flips._previewEndTangentFlipped = _previewEndTangentFlipped;
    return chosen;
}

/** A few curves, then 15 calls to the drawing tool, all at height 0. */
function randomSession(seed: number): Laying {
    const random = seeded(seed);
    const between = (min: number, max: number) => min + random() * (max - min);
    const chance = (p: number) => random() < p;
    const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
    const s = new Laying(`laying seed ${seed}`, ACCURATE);

    const free = (): XY => [between(-20, 120), between(-20, 120)];
    // Some track to start with, gently to tightly curved.
    for (let i = 0; i < 3; i++) {
        const from: XY = [between(0, 80), i * 40 + between(-10, 10)];
        const [heading, length] = [between(-0.6, 0.6), between(20, 60)];
        const to: XY = [
            from[0] + length * Math.cos(heading),
            from[1] + length * Math.sin(heading),
        ];
        const bulge = pick([0, 0.01, 0.1, 0.3]) * between(-length, length);
        const control: XY = [
            (from[0] + to[0]) / 2 - bulge * Math.sin(heading),
            (from[1] + to[1]) / 2 + bulge * Math.cos(heading),
        ];
        const laid = s.lay(from, to, 0, control);
        // Onwards from its end, which makes a joint with two sides.
        if (chance(0.5)) {
            const tangent: XY = [to[0] - control[0], to[1] - control[1]];
            const size = Math.hypot(...tangent);
            const next: XY = [
                to[0] + (20 * tangent[0]) / size,
                to[1] + (20 * tangent[1]) / size,
            ];
            const c = s.joint(next, [tangent[0] / size, tangent[1] / size]);
            s.connect(laid.b, c);
        }
    }

    const somewhere = (): XY => {
        const roll = random();
        const segment = pick(s.segments());
        if (roll < 0.35) {
            const joint = s.graph.getJoint(pick(s.joints()))!.position;
            return [joint.x + between(-0.2, 0.2), joint.y + between(-0.2, 0.2)];
        }
        if (roll < 0.6) return s.beside(segment, between(0.05, 0.95));
        if (roll < 0.75) {
            const away = (chance(0.5) ? 1 : -1) * between(0.8, 1.4);
            return s.beside(segment, between(0.05, 0.95), away);
        }
        return free();
    };

    const first = s.steps.length;
    let hovers = 0;
    while (s.steps.length - first < 15) {
        const roll = random();
        if (hovers === 0 && roll < 0.85) {
            s.hoverStart(somewhere());
            hovers = 1;
        } else if (hovers === 1 && roll < 0.85) {
            s.hoverEnd(somewhere());
            hovers = 2;
        } else if (chance(hovers === 2 ? 0.35 : 0.05)) {
            s.commit();
            hovers = 0;
        } else {
            const other = random();
            if (other < 0.2) {
                s.hoverEnd(somewhere());
                if (hovers === 1) hovers = 2;
            } else if (other < 0.3) {
                // Cancels first when there is an end (D13).
                s.hoverStart(somewhere());
                hovers = 1;
            } else if (other < 0.42) s.flipStart();
            else if (other < 0.54) s.flipEnd();
            else if (other < 0.72) s.tension(chance(0.5) ? 1 : -1);
            else if (other < 0.82) s.toggleStraightLine();
            else if (other < 0.9) s.gauge(chance(0.3) ? 1.435 : 1.067);
            else if (other < 0.95) {
                s.protect(pick(s.segments()), chance(0.7));
            } else {
                s.cancel();
                hovers = 0;
            }
        }
    }
    return s;
}

function checkCoverage(): void {
    const bands = ['flat', 'bent', 'sharp'];
    const wanted = {
        pairs: TYPES.flatMap(a => TYPES.map(b => `${a} to ${b}`)),
        // `graphRefused` needs a hover gone stale, which the core names so.
        refusals: [
            'incomplete',
            'extendAngle',
            'gaugeMismatch',
            'slopedBranch',
            'protectedSegment',
            'alreadyJoined',
        ],
        shapes: [
            ...TYPES.flatMap(a => TYPES.map(b => `laid ${a} to ${b}`)),
            ...bands.map(a => `quadratic ${a}`),
            ...bands.flatMap(a => bands.map(b => `cubic ${a} ${b}`)),
            'straight line',
            'straight line to track',
            'end turned',
            'end as drawn',
        ],
    };
    for (const key of ['pairs', 'refusals', 'shapes'] as const) {
        const missing = wanted[key].filter(one => !covered[key].has(one));
        if (missing.length > 0) {
            throw new Error(`no session has ${key}: ${missing.join(', ')}`);
        }
    }
}

export function recordLaying() {
    // TypeScript warns on each refusal and logs each time storage grows.
    const { info, warn } = console;
    const { getProjection } = BCurve.prototype;
    console.info = console.warn = () => {};
    PreviewCurveCalculator.prototype.getPreviewCurve = gentlerPreview;
    try {
        const create = (name: string) => new Laying(name, EXACT);
        const scripted = pairSessions(create);
        for (const [name, script] of Object.entries(SCRIPTS)) {
            const s = create(name);
            script(s);
            scripted.push(s);
        }
        BCurve.prototype.getProjection = accurateProjection;
        const random = Array.from({ length: 300 }, (_, i) =>
            randomSession(i + 1)
        );
        checkCoverage();
        return {
            sessions: [...scripted, ...random].map(
                ({ name, tolerance, steps }) => ({ name, tolerance, steps })
            ),
            commits: covered.commits,
            laid: covered.laid,
            cancelled: covered.cancelled,
        };
    } finally {
        PreviewCurveCalculator.prototype.getPreviewCurve = getPreviewCurve;
        BCurve.prototype.getProjection = getProjection;
        console.info = info;
        console.warn = warn;
    }
}
