import type { Laying, Outcome } from './laying.js';
import type { XY } from './shared.js';

/**
 * Two curves of one arc, turning left by `turn` over `length` metres each,
 * heading east at `middle`. Gives its joints and segments from west to east.
 */
function track(
    s: Laying,
    middle: XY,
    length: number,
    turn: number,
    height = 0
) {
    const radius = turn === 0 ? 0 : length / turn;
    const at = (side: number): { position: XY; tangent: XY } => {
        const heading = side * turn;
        const [dx, dy] =
            turn === 0
                ? [side * length, 0]
                : [
                      radius * Math.sin(heading),
                      radius * (1 - Math.cos(heading)),
                  ];
        return {
            position: [middle[0] + dx, middle[1] + dy],
            tangent: [Math.cos(heading), Math.sin(heading)],
        };
    };
    const joints = [-1, 0, 1].map(side => {
        const { position, tangent } = at(side);
        return s.joint(position, tangent, height);
    });
    const reach = turn === 0 ? length / 2 : radius * Math.tan(turn / 2);
    const segments = [-1, 0].map((side, i) => {
        const { position, tangent } = at(side);
        const control: XY = [
            position[0] + tangent[0] * reach,
            position[1] + tangent[1] * reach,
        ];
        return s.connect(joints[i]!, joints[i + 1]!, [control])!;
    });
    return { joints, segments };
}

export const TYPES = [
    'new',
    'contrained',
    'extendingTrack',
    'branchJoint',
    'branchCurve',
] as const;

/** Track lengths and turns: straight, and three radii around the thresholds. */
const ARCS = {
    straight: [40, 0],
    'radius 300': [40, 40 / 300],
    'radius 70': [35, 35 / 70],
    'radius 30': [18, 18 / 30],
} as const;

/** What a session does between choosing its two ends and committing. */
const VARIANTS: Record<
    string,
    (s: Laying, from: () => XY, to: () => XY) => void
> = {
    plain: (s, from, to) => {
        s.hoverStart(from());
        s.hoverEnd(to());
    },
    flipped: (s, from, to) => {
        s.flipStart();
        s.flipEnd();
        s.hoverStart(from());
        s.hoverEnd(to());
    },
    'straight line': (s, from, to) => {
        s.toggleStraightLine();
        s.hoverStart(from());
        s.hoverEnd(to());
        s.flipStart();
    },
    adjusted: (s, from, to) => {
        s.hoverStart(from());
        s.hoverEnd(to());
        s.flipStart();
        s.flipEnd();
        // A flip against a turned tangent is used up by this hover.
        s.hoverEnd(to());
        for (let i = 0; i < 5; i++) s.tension(1);
        s.toggleStraightLine();
        for (let i = 0; i < 8; i++) s.tension(-1);
        s.toggleStraightLine();
        s.flipEnd();
    },
};

type Type = (typeof TYPES)[number];

/**
 * What TypeScript makes of each pair, the same for every radius. A straight
 * line runs along the start's tangent either way round, so it always lays.
 */
function expected(from: Type, to: Type, variant: string): Outcome {
    if (variant === 'straight line') return 'laid';
    const toEnd = to === 'extendingTrack';
    // The preview turns an end's tangent to face the start, so a cubic reaches
    // a track end the wrong way round until the end is flipped. A free start
    // makes a quadratic instead, which is right until flipped.
    const refused =
        variant === 'plain'
            ? toEnd && from !== 'new'
            : from === 'extendingTrack' || (toEnd && from === 'new');
    return refused ? 'extendAngle' : 'laid';
}

/** Every start and end pair of the table in new-joint.ts, laid each way. */
export function pairSessions(create: (name: string) => Laying): Laying[] {
    const sessions: Laying[] = [];
    for (const [arc, [length, turn]] of Object.entries(ARCS)) {
        for (const from of TYPES) {
            for (const to of TYPES) {
                for (const [variant, run] of Object.entries(VARIANTS)) {
                    const s = create(`${from} to ${to}, ${arc}, ${variant}`);
                    const a = track(s, [0, 0], length, turn);
                    const b = track(s, [130, 25], length, -turn);
                    // At t = k/500, where TypeScript's sampling is exact.
                    const starts: Record<(typeof TYPES)[number], () => XY> = {
                        new: () => [45, -25],
                        contrained: () => s.beside(a.segments[1]!, 0.6, 1.1),
                        extendingTrack: () => s.near(a.joints[2]!),
                        branchJoint: () => s.near(a.joints[1]!),
                        branchCurve: () => s.beside(a.segments[0]!, 0.6),
                    };
                    const ends: Record<(typeof TYPES)[number], () => XY> = {
                        new: () => [80, 45],
                        contrained: () => s.beside(b.segments[0]!, 0.4, -1.1),
                        extendingTrack: () => s.near(b.joints[0]!),
                        branchJoint: () => s.near(b.joints[1]!),
                        branchCurve: () => s.beside(b.segments[1]!, 0.4),
                    };
                    run(s, starts[from], ends[to]);
                    s.commits(expected(from, to, variant));
                    sessions.push(s);
                }
            }
        }
    }
    return sessions;
}

/** Hovers both ends and commits, which must come to `outcome`. */
function draw(s: Laying, from: XY, to: XY, outcome: Outcome): void {
    s.hoverStart(from);
    s.hoverEnd(to);
    s.commits(outcome);
}

/** One script for each refusal and height rule, by name. */
export const SCRIPTS: Record<string, (s: Laying) => void> = {
    'lay, extend and commit twice': s => {
        s.commits('incomplete');
        s.hoverStart([0, 0]);
        s.commits('incomplete');
        s.hoverEnd([10, 0]);
        draw(s, [0, 0], [60, 0], 'laid');
        s.commits('incomplete');
        draw(s, [60, 0], [120, 20], 'laid');
        draw(s, [120, 20], [180, 20], 'laid');
        draw(s, [0, 0], [-60, 30], 'laid');
        draw(s, [30, 0], [90, 40], 'laid');
        s.hoverStart([0, 60]);
        s.hoverStart([0, 70]);
        s.hoverEnd([60, 70]);
        s.cancel();
        s.commits('incomplete');
    },
    'closing a gap needs a flip': s => {
        const west = s.lay([0, 0], [50, 0]);
        const east = s.lay([90, 0], [140, 0]);
        draw(s, s.near(west.b), s.near(east.a), 'extendAngle');
        s.hoverStart(s.near(west.b));
        s.hoverEnd(s.near(east.a));
        s.flipEnd();
        s.commits('laid');
    },
    'along a straight track, against its direction and with it': s => {
        // No bend shows which way round the end is right.
        const { segment } = s.lay([0, 0], [100, 0]);
        const beside = (t: number) => s.beside(segment, t, 1.1);
        draw(s, beside(0.7), beside(0.3), 'laid');
        draw(s, [20, -30], [80, -30], 'laid');
        draw(s, [180, -30], [120, -30], 'laid');
        // From the middle of one to the middle of the other, drawn towards it.
        draw(s, [44, -30], [156, -30], 'laid');
    },
    'extending at the wrong angle': s => {
        const { a, b } = s.lay([0, 0], [50, 0]);
        s.hoverStart(s.near(b));
        s.hoverEnd([100, 10]);
        s.flipStart();
        s.commits('extendAngle');
        s.hoverStart([100, 10]);
        s.hoverEnd(s.near(b));
        s.flipEnd();
        s.commits('extendAngle');
        s.toggleStraightLine();
        s.hoverStart(s.near(a));
        s.hoverEnd([40, 20]);
        s.flipStart();
        s.commits('extendAngle');
    },
    'gauges must match': s => {
        const first = s.lay([0, 0], [50, 0]);
        const second = s.lay([0, 30], [50, 30]);
        const junction = track(s, [0, 60], 40, 0);
        const middle = s.near(junction.joints[1]!);
        s.gauge(1.435);
        draw(s, s.near(first.b), [100, -20], 'gaugeMismatch');
        draw(s, [-50, -20], s.near(first.a), 'gaugeMismatch');
        draw(s, middle, [60, 90], 'gaugeMismatch');
        draw(s, [60, 90], middle, 'gaugeMismatch');
        draw(s, s.beside(second.segment, 0.4), [90, 45], 'gaugeMismatch');
        draw(s, [20, -30], s.beside(first.segment, 0.4), 'gaugeMismatch');
        // Beside track only takes its direction.
        draw(s, s.beside(first.segment, 0.6, -1.1), [100, -25], 'laid');
        draw(s, [120, 0], [160, 0], 'laid');
        // The gauge that counts is the one at the commit.
        s.gauge(1.067);
        s.hoverStart(s.near(second.b));
        s.hoverEnd([100, 30]);
        s.gauge(1.435);
        s.commits('gaugeMismatch');
        s.hoverStart(s.near(second.b));
        s.hoverEnd([100, 30]);
        s.gauge(1.067);
        s.commits('laid');
    },
    'branches stay level': s => {
        const flat = s.lay([0, 0], [80, 0]);
        const ramp = s.lay([0, 60], [80, 60]);
        s.height(ramp.a, 100);
        s.height(ramp.b, 102);
        const other = s.lay([0, -60], [80, -60]);
        draw(s, s.beside(ramp.segment, 0.4), [100, 40], 'slopedBranch');
        draw(s, [0, 30], s.beside(ramp.segment, 0.6), 'slopedBranch');
        // Halfway up, at the very height of the free end: only the slope is
        // against these. So high up, TypeScript's `t`, a rounding error off
        // a half, still gives exactly 101 m.
        s.elevation(101);
        const halfway = s.beside(ramp.segment, 0.5);
        for (const [from, to] of [
            [halfway, [100, 40]],
            [[0, 30], halfway],
        ] as const) {
            s.hoverStart([...from]);
            s.hoverEnd([...to]);
            s.level();
            s.commits('slopedBranch');
        }
        s.elevation(0);
        s.hoverStart(s.beside(flat.segment, 0.4));
        s.hoverEnd([80, 30]);
        // Nothing moves while the start is a branch.
        s.raise();
        s.lower();
        s.commits('laid');
        s.elevation(3);
        draw(s, [100, -30], [140, -30], 'laid');
        s.elevation(0);
        // The start keeps the height it was hovered with.
        s.hoverStart(s.beside(other.segment, 0.4));
        s.elevation(3);
        s.hoverEnd([80, -30]);
        s.commits('slopedBranch');
        s.elevation(0);
        const third = s.lay([0, -90], [80, -90]);
        draw(s, [80, -120], s.beside(third.segment, 0.6), 'laid');
    },
    'protected track is not branched from': s => {
        const flat = s.lay([0, 0], [80, 0]);
        s.protect(flat.segment);
        const on = (t: number, away = 0) => s.beside(flat.segment, t, away);
        draw(s, on(0.4), [80, 30], 'protectedSegment');
        draw(s, [0, 30], on(0.6), 'protectedSegment');
        // Extending it and laying beside it leave it whole.
        draw(s, s.near(flat.b), [130, 10], 'laid');
        draw(s, on(0.4, 1.1), [70, 30], 'laid');
        s.protect(flat.segment, false);
        draw(s, on(0.4), [80, -30], 'laid');
    },
    'ends already joined': s => {
        // Three in a row, so the middle one has a branch joint at both ends.
        const joints = [0, 40, 80, 120].map(x => s.joint([x, 0]));
        const [first, middle] = [0, 1, 2].map(i =>
            s.connect(joints[i]!, joints[i + 1]!)!
        );
        const [end, one, two] = joints.map(n => s.near(n));
        draw(s, one!, two!, 'alreadyJoined');
        draw(s, two!, one!, 'alreadyJoined');
        draw(s, one!, s.beside(middle!, 0.5), 'alreadyJoined');
        draw(s, s.beside(first!, 0.5), one!, 'alreadyJoined');
        draw(
            s,
            s.beside(middle!, 0.2),
            s.beside(middle!, 0.8),
            'alreadyJoined'
        );
        // A track end has to be left the right way before this is looked at.
        s.flipStart();
        draw(s, end!, one!, 'alreadyJoined');
        draw(s, end!, s.beside(first!, 0.6), 'alreadyJoined');
    },
    'curve to curve between crossing tracks': s => {
        const level = s.lay([0, 0], [100, 0]);
        const across = s.lay([50, -50], [50, 50]);
        const [from, to] = [
            s.beside(level.segment, 0.2),
            s.beside(across.segment, 0.8),
        ];
        draw(s, from, to, 'laid');
    },
    'raise and lower': s => {
        s.raise();
        s.raise();
        s.lower();
        s.hoverStart([0, 0]);
        s.raise();
        s.hoverEnd([60, 0]);
        s.raise();
        s.raise();
        s.lower();
        s.commits('laid');
        s.elevation(0);
        s.elevationStep(0.25);
        s.hoverStart([0, 30]);
        s.hoverEnd([60, 30]);
        s.lower();
        s.lower();
        s.lower();
        s.commits('laid');
        s.elevationStep(1);
        s.elevation(0);
        const flat = s.lay([0, 60], [60, 60]);
        s.hoverStart(s.near(flat.b));
        s.hoverEnd([100, 80]);
        s.raise();
        s.raise();
        s.commits('laid');
        s.elevation(0);
        s.hoverStart(s.beside(flat.segment, 0.4, 1.1));
        s.raise();
        s.hoverEnd([60, 90]);
        s.lower();
        s.lower();
        s.commits('laid');
        s.elevation(200);
        s.hoverStart([0, 120]);
        s.hoverEnd([60, 120]);
        s.raise();
        s.elevation(-250);
        s.hoverEnd([60, 120]);
        s.lower();
        s.commits('laid');
    },
    'sloped track from and to its joints': s => {
        const ramp = s.lay([0, 0], [60, 0]);
        s.height(ramp.b, 5);
        s.elevation(5);
        s.hoverStart(s.near(ramp.b));
        s.elevation(2);
        s.hoverEnd([120, 10]);
        s.commits('laid');
        // Another ramp, as laying has made that joint a branch joint.
        s.elevation(0);
        const second = s.lay([0, 80], [60, 80]);
        s.height(second.b, 5);
        s.elevation(1.005);
        s.hoverStart([120, 90]);
        s.elevation(5);
        s.hoverEnd(s.near(second.b));
        s.commits('laid');
        // The joint at the foot of the ramp is at 0.
        s.elevation(0);
        s.hoverStart(s.near(ramp.a));
        s.hoverEnd([-60, 10]);
        s.commits('laid');
    },
};
