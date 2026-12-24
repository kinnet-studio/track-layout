import type { TrackGraph } from '../../tracks/track.js';
import {
    BLADE,
    FLANGEWAY,
    FROG,
    RAIL,
    RAIL_TOP,
    SLEEPER_PITCH,
    sleeperLength,
} from './dims.js';
import { type PathPoint, SegmentPath } from './segment-path.js';
import type { RailCaps, RailRow } from './track-mesh.js';

/*
 * Turnouts, worked out from the branches' own curves.
 *
 * Every rail is described by its running face, the edge the wheels' flanges
 * run against, and by its width away from it. A rail is as wide as the space
 * to its neighbour's running face allows, up to a whole head. That one rule
 * tapers the blades beside the stock rails and the V of the frog.
 *
 * Branches are numbered left to right as they leave the joint. Branch j's left
 * rail starts as a blade beside branch j-1's, and branch i's right rail beside
 * branch i+1's. Branch i's right rail crosses branch j's left one, for every
 * i < j, at a frog.
 */

/** Which end of a joint a turnout is on. */
export type JointSide = 'tangent' | 'reverseTangent';

export type TurnoutBranch = {
    segment: number;
    /** The branch's centreline, leaving the joint. */
    path: SegmentPath;
    gauge: number;
    slab: boolean;
    /** How far along the branch the turnout may reach. */
    limit: number;
};

export type PlannedRail = {
    kind: 'stock' | 'blade' | 'closure' | 'vee' | 'wing' | 'guard';
    /** The branch whose wheels it guides. */
    segment: number;
    rows: RailRow[];
    /** The ends that lie in the open; the others meet another rail. */
    caps: RailCaps;
    /** For a blade: whether it stands off to clear the open route. */
    open?: boolean;
};

type Vec3 = [number, number, number];

/** The floor of a frog's flangeways, between its wing rails. */
export type PlannedPlate = { left: Vec3[]; right: Vec3[] };

export type PlannedSleeper = {
    /** Its left and right ends. */
    from: { x: number; y: number };
    to: { x: number; y: number };
    z: number;
    slope: number;
};

export type TurnoutPlan = {
    /** The segment the blades lie for. */
    route: number;
    /** The branches' segments, left to right. */
    order: number[];
    rails: PlannedRail[];
    plates: PlannedPlate[];
    sleepers: PlannedSleeper[];
    /**
     * How far along each branch, from the joint, the turnout draws the rails
     * and the sleepers in place of the plain ones.
     */
    claims: Map<number, { rails: number; sleepers: number }>;
};

/** The spacing of the points the running faces are worked out from (m). */
const STEP = 0.2;
/** The most a branch is followed (m); a 1 in 40 turnout fits. */
const MAX_REACH = 160;
/** The least space between neighbouring sleepers' ends (m). */
const SLEEPER_GAP = 0.12;
/** The most the branches' heights may differ at a frog (m). */
const MAX_STEP_UP = 0.05;
/** A wing rail runs on until the V is this wide (m), within limits (m). */
const WING_SPREAD = 0.17;
const WING_MAX = 5;
/** How far a planed rail reaches into the one it lies against (m). */
const LAP = 0.001;
/** The least length of rail between one frog's nose and the next's throat (m). */
const MIN_BETWEEN_FROGS = 0.5;
/** The least space around a guard rail (m). */
const GUARD_ROOM = 0.05;
/** Rows are at most this far apart where a rail's shape changes (m). */
const ROW_STEP = 0.4;
/**
 * How far a face is carried on straight before the joint (m), for a branch
 * that leaves at a slight angle to its neighbours.
 */
const BEFORE_JOINT = 0.25;
/** How far a branch may stray across its neighbour near the joint (m). */
const MAX_STRAY = 0.005;

const LEFT = 1;
const RIGHT = -1;
type Hand = typeof LEFT | typeof RIGHT;

/** One rail's running face along a branch, at `STEP` spacing. */
class Face {
    constructor(
        readonly branch: number,
        readonly hand: Hand,
        private readonly _path: SegmentPath,
        private readonly _half: number,
        private readonly _points: readonly PathPoint[]
    ) {}

    /** The point on the face abreast of `s` on the branch's centreline. */
    at(s: number): PathPoint {
        return this._offset(this._path.at(s));
    }

    /**
     * Where this face passes abreast of `p`: its distance to the left of `p`
     * (negative to the right), and the station there. Null past its ends,
     * bar the little before the joint.
     */
    abreast(p: PathPoint): { left: number; s: number } | null {
        const points = this._points;
        const ahead = (i: number) => {
            const q = this._offset(points[i]!);
            return (q.x - p.x) * p.hx + (q.y - p.y) * p.hy;
        };
        let i = Math.min(
            points.length - 2,
            Math.max(0, Math.floor(p.s / STEP))
        );
        while (i > 0 && ahead(i) > 0) i--;
        while (i < points.length - 2 && ahead(i + 1) < 0) i++;
        const a = ahead(i);
        const b = ahead(i + 1);
        const back = i === 0 ? BEFORE_JOINT : 1e-6;
        if (a > back || b < -1e-6 || b - a < 1e-9) return null;
        const u = -a / (b - a);
        const from = points[i]!;
        const to = points[i + 1]!;
        if (u < 0) {
            const q = this._offset(from);
            return {
                left:
                    (q.x + a * q.hx - p.x) * -p.hy +
                    (q.y + a * q.hy - p.y) * p.hx,
                s: 0,
            };
        }
        const q = this.at(from.s + (to.s - from.s) * u);
        return {
            left: (q.x - p.x) * -p.hy + (q.y - p.y) * p.hx,
            s: q.s,
        };
    }

    private _offset(p: PathPoint): PathPoint {
        const d = this._half * this.hand;
        return { ...p, x: p.x - p.hy * d, y: p.y + p.hx * d };
    }
}

/** The first station in `from`…`to` where `value` falls to `level`. */
function falls(
    value: (s: number) => number | null,
    level: number,
    from: number,
    to: number
): number | null {
    let low = from;
    for (let s = from; ; s = Math.min(to, s + STEP)) {
        const v = value(s);
        if (v === null) return null;
        if (v <= level) {
            let high = s;
            for (let k = 0; k < 24 && high - low > 1e-6; k++) {
                const middle = (low + high) / 2;
                const m = value(middle);
                if (m !== null && m <= level) high = middle;
                else low = middle;
            }
            return high;
        }
        if (s >= to) return null;
        low = s;
    }
}

/** Stations from `from` to `to`, evenly spread and at most `ROW_STEP` apart. */
function stations(from: number, to: number, step = ROW_STEP): number[] {
    const count = Math.max(1, Math.ceil((to - from) / step));
    return Array.from(
        { length: count + 1 },
        (_, i) => from + ((to - from) * i) / count
    );
}

/** A section with its running face `shift` metres left of `p`. */
function row(
    p: PathPoint,
    field: Hand,
    shift = 0,
    width: number = RAIL.head,
    drop = 0
): RailRow {
    return {
        x: p.x - p.hy * shift,
        y: p.y + p.hx * shift,
        z: p.z,
        fx: -p.hy * field,
        fy: p.hx * field,
        width,
        drop,
    };
}

/** A tip-loaded blade's bend: 1 at the tip, easing to 0 at the heel. */
const bend = (u: number) => (2 - 3 * u + u ** 3) / 2;

/** One frog, as seen along one of its two rails. */
type Crossing = {
    throat: number;
    nose: number;
    wingEnd: number;
    /** How far the wing rail beside this rail flares out at its end. */
    spread: number;
};
type Frog = {
    i: number;
    j: number;
    /** Along branch i's right rail, and along branch j's left one. */
    right: Crossing;
    left: Crossing;
};

/** The distance a wing or guard rail's end flares out at `s`. */
function flare(s: number, end: number, spread = FROG.flareSpread): number {
    const u = 1 - Math.abs(end - s) / FROG.flare;
    return u > 0 ? u * spread : 0;
}

/**
 * Work out a turnout from its branches, or null where one can't be built:
 * see "When it doesn't fit" in the design doc.
 */
export function planTurnout(
    given: readonly TurnoutBranch[]
): TurnoutPlan | null {
    if (given.length < 2) return null;
    const gauge = given[0]!.gauge;
    if (given.some(b => Math.abs(b.gauge - gauge) > 1e-6)) return null;
    const half = gauge / 2;
    const length = sleeperLength(gauge);

    const branches = leftToRight(given, gauge, length);
    if (branches === null) return null;
    const { ordered, reach } = branches;
    const n = ordered.length;

    const centres = ordered.map(b =>
        stations(0, Math.min(reach, b.limit), STEP).map(s => b.path.at(s))
    );
    const faceOf = (branch: number, hand: Hand) =>
        new Face(branch, hand, ordered[branch]!.path, half, centres[branch]!);
    const left = ordered.map((_, i) => faceOf(i, LEFT));
    const right = ordered.map((_, i) => faceOf(i, RIGHT));
    const ends = ordered.map(b => Math.min(reach, b.limit));

    /** From face `a` at `s`, the space towards `hand` to face `b`. */
    const space = (a: Face, b: Face, hand: Hand) => (s: number) => {
        const found = b.abreast(a.at(s));
        return found === null ? null : found.left * hand;
    };

    const frogs: Frog[] = [];
    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
            const onRight = crossing(
                space(right[i]!, left[j]!, LEFT),
                ends[i]!
            );
            const onLeft = crossing(
                space(left[j]!, right[i]!, RIGHT),
                ends[j]!
            );
            if (onRight === null || onLeft === null) return null;
            const step =
                right[i]!.at(onRight.nose).z - left[j]!.at(onLeft.nose).z;
            if (Math.abs(step) > MAX_STEP_UP) return null;
            frogs.push({ i, j, right: onRight, left: onLeft });
        }
    }

    for (const { i, j, right: onRight, left: onLeft } of frogs) {
        for (const [face, c] of [
            [right[i]!, onRight],
            [left[j]!, onLeft],
        ] as const) {
            const others = [...left, ...right].filter(
                f => f !== right[i] && f !== left[j]
            );
            if (!fitWing(face, others, c)) return null;
        }
    }

    const route = straightest(ordered);
    const rails: PlannedRail[] = [];
    const claims = ordered.map((_, b) =>
        Math.max(
            ...frogs
                .filter(f => f.i === b || f.j === b)
                .map(f => {
                    const c = f.i === b ? f.right : f.left;
                    return Math.max(c.wingEnd, c.nose + FROG.guardAfter);
                })
        )
    );
    if (claims.some((claim, b) => claim > ends[b]!)) return null;

    // From the outside in: an open blade has to clear the one outside it.
    const standsOff = new Map<Face, (s: number) => number>();
    for (const hand of [LEFT, RIGHT] as const) {
        for (let k = 0; k < n; k++) {
            const b = hand === LEFT ? k : n - 1 - k;
            const built = buildRail(b, hand);
            if (built === null) return null;
            rails.push(...built);
        }
    }
    rails.push(...guardRails());

    return {
        route: ordered[route]!.segment,
        order: ordered.map(b => b.segment),
        rails,
        plates: frogs.map(plate),
        ...sleepers(),
    };

    /** One branch's rail on one side, from its blade to the claim's end. */
    function buildRail(b: number, hand: Hand): PlannedRail[] | null {
        const face = (hand === LEFT ? left : right)[b]!;
        const segment = ordered[b]!.segment;
        // The rail outside this one: its stock rail, or null if it is one.
        const outer = (hand === LEFT ? left[b - 1] : right[b + 1]) ?? null;
        const out: PlannedRail[] = [];
        let from = 0;
        const room = outer === null ? null : space(face, outer, hand);
        if (room !== null) {
            const widens = (s: number) => {
                const v = room(s);
                return v === null ? null : -v;
            };
            // How far the rail outside stands off towards this one there.
            const pushed = (s: number) => {
                const at = outer!.abreast(face.at(s));
                return at === null ? 0 : (standsOff.get(outer!)?.(at.s) ?? 0);
            };
            const tip = falls(widens, -BLADE.tip, 0, claims[b]!);
            const heel =
                tip === null
                    ? null
                    : falls(
                          s => {
                              const v = room(s);
                              if (v === null) return null;
                              const spare = v - pushed(s) - RAIL.head;
                              return Math.max(BLADE.heel - v, -spare);
                          },
                          0,
                          tip,
                          claims[b]!
                      );
            if (tip === null || heel === null) return null;
            // The wheels on the open route pass between this blade and the
            // rail outside it only if the route lies on that rail's side.
            const open = hand === LEFT ? b > route : b < route;
            const widthAt = (s: number) =>
                Math.min(RAIL.head, (room(s) ?? RAIL.head) + LAP);
            const off = (s: number) => {
                if (!open || s >= heel) return 0;
                const u = Math.max(0, (s - tip) / (heel - tip));
                return Math.max(
                    BLADE.throw * bend(u),
                    pushed(s) + widthAt(s) - (room(s) ?? RAIL.head)
                );
            };
            standsOff.set(face, off);
            out.push({
                kind: 'blade',
                segment,
                caps: { start: true },
                open,
                rows: stations(tip, heel).map(s => {
                    const width = widthAt(s);
                    const planed = 1 - (width - BLADE.tip) / 0.04;
                    return row(
                        face.at(s),
                        hand,
                        -hand * off(s),
                        width,
                        BLADE.drop * Math.max(0, planed)
                    );
                }),
            });
            from = heel;
        }

        const crossings = frogs
            .filter(f => (hand === LEFT ? f.j : f.i) === b)
            .map(f => ({
                frog: f,
                here: hand === LEFT ? f.left : f.right,
                there: hand === LEFT ? f.right : f.left,
                other: hand === LEFT ? right[f.i]! : left[f.j]!,
            }))
            .sort((p, q) => p.here.throat - q.here.throat);
        // How wide the V lets this rail be, past the frogs already crossed.
        const passed: ((s: number) => number | null)[] = [];
        const width = (s: number) =>
            Math.min(RAIL.head, ...passed.map(v => LAP - (v(s) ?? -1) / 2));
        const piece = (to: number): PlannedRail => ({
            kind:
                passed.length > 0
                    ? 'vee'
                    : outer === null
                      ? 'stock'
                      : 'closure',
            segment,
            caps: { start: passed.length > 0 },
            rows: stations(from, to).map(s =>
                row(face.at(s), hand, 0, width(s))
            ),
        });
        for (const { here, there, other } of crossings) {
            const least = passed.length > 0 ? MIN_BETWEEN_FROGS : 0;
            if (here.throat <= from + least) return null;
            const before = piece(here.throat);
            out.push(before);
            // Past the throat it turns to run beside the other rail's nose.
            const wing = stations(there.throat, there.wingEnd, 0.2).slice(1);
            out.push({
                kind: 'wing',
                segment,
                caps: { end: true },
                rows: [
                    before.rows[before.rows.length - 1]!,
                    ...wing.map(s =>
                        row(
                            other.at(s),
                            hand,
                            hand *
                                (FLANGEWAY +
                                    flare(s, there.wingEnd, there.spread))
                        )
                    ),
                ],
            });
            passed.push(space(face, other, hand === LEFT ? RIGHT : LEFT));
            from = here.nose;
        }
        out.push(piece(claims[b]!));
        return out;
    }

    /** A guard rail inside the far rail of both routes through each frog. */
    function guardRails(): PlannedRail[] {
        const spans = new Map<Face, [number, number][]>();
        for (const { i, j, right: onRight, left: onLeft } of frogs) {
            for (const [face, nose] of [
                [left[i]!, onRight.nose],
                [right[j]!, onLeft.nose],
            ] as const) {
                const from = Math.max(0, nose - FROG.guardBefore);
                const to = nose + FROG.guardAfter;
                const list = spans.get(face) ?? [];
                const touching = list.find(s => from <= s[1] && to >= s[0]);
                if (touching === undefined) list.push([from, to]);
                else {
                    touching[0] = Math.min(touching[0], from);
                    touching[1] = Math.max(touching[1], to);
                }
                spans.set(face, list);
            }
        }
        const out: PlannedRail[] = [];
        for (const [face, list] of spans) {
            const inward = face.hand === LEFT ? RIGHT : LEFT;
            for (const [from, to] of list) {
                const along = stations(from, to, 0.2);
                if (!along.every(s => guardFits(face, inward, s))) continue;
                out.push({
                    kind: 'guard',
                    segment: ordered[face.branch]!.segment,
                    caps: { start: true, end: true },
                    rows: along.map(s =>
                        row(
                            face.at(s),
                            inward,
                            inward * (FLANGEWAY + flare(s, from) + flare(s, to))
                        )
                    ),
                });
            }
        }
        return out;
    }

    /** Whether nothing else stands where a guard rail beside `face` would. */
    function guardFits(face: Face, inward: Hand, s: number): boolean {
        const p = face.at(s);
        // A frog's wing rail guides the wheels there already.
        for (const { i, j, right: onRight, left: onLeft } of frogs) {
            const c =
                face === right[i] ? onRight : face === left[j] ? onLeft : null;
            if (
                c !== null &&
                s > c.throat - GUARD_ROOM &&
                s < c.wingEnd + GUARD_ROOM
            )
                return false;
        }
        const near = FLANGEWAY - GUARD_ROOM;
        const far = FLANGEWAY + FROG.flareSpread + RAIL.head + GUARD_ROOM;
        return [...left, ...right].every(other => {
            if (other === face) return true;
            const found = other.abreast(p);
            if (found === null) return true;
            // The rail's head, from its running face to its field side.
            const a = found.left * inward;
            const b = a + other.hand * inward * RAIL.head;
            return Math.max(a, b) < near || Math.min(a, b) > far;
        });
    }

    /** The floor between a frog's wing rails. */
    function plate({ i, j, right: onRight, left: onLeft }: Frog): PlannedPlate {
        const up = RAIL_TOP - FROG.depth;
        const edge = (face: Face, c: Crossing, hand: Hand): Vec3[] =>
            stations(0, 1, 1 / 12).map(u => {
                const s = c.throat + (c.wingEnd - c.throat) * u;
                const p = row(
                    face.at(s),
                    hand,
                    hand * (FLANGEWAY + flare(s, c.wingEnd, c.spread))
                );
                return [p.x, p.y, p.z + up];
            });
        // Branch i's right rail is the left side of the V.
        return {
            left: edge(right[i]!, onRight, LEFT),
            right: edge(left[j]!, onLeft, RIGHT),
        };
    }

    /** Sleepers across every branch whose own would touch its neighbour's. */
    function sleepers(): Pick<TurnoutPlan, 'sleepers' | 'claims'> {
        const list: PlannedSleeper[] = [];
        let count = 0;
        if (!ordered.some(b => b.slab)) {
            const limit = Math.min(...ordered.map(b => b.limit));
            for (; (count + 1) * SLEEPER_PITCH <= limit; count++) {
                const s = (count + 0.5) * SLEEPER_PITCH;
                const points = ordered.map(b => b.path.at(s));
                const groups = [[points[0]!]];
                for (let b = 1; b < n; b++) {
                    const p = points[b]!;
                    const q = points[b - 1]!;
                    const apart = Math.hypot(p.x - q.x, p.y - q.y);
                    if (apart < length + SLEEPER_GAP)
                        groups[groups.length - 1]!.push(p);
                    else groups.push([p]);
                }
                if (groups.length === n) break;
                for (const group of groups) {
                    const a = group[0]!;
                    const z = group[group.length - 1]!;
                    const mean = (read: (p: PathPoint) => number) =>
                        group.reduce((sum, p) => sum + read(p), 0) /
                        group.length;
                    list.push({
                        from: {
                            x: a.x - (a.hy * length) / 2,
                            y: a.y + (a.hx * length) / 2,
                        },
                        to: {
                            x: z.x + (z.hy * length) / 2,
                            y: z.y - (z.hx * length) / 2,
                        },
                        z: mean(p => p.z),
                        slope: mean(p => p.slope),
                    });
                }
            }
        }
        return {
            sleepers: list,
            claims: new Map(
                ordered.map((b, i) => [
                    b.segment,
                    { rails: claims[i]!, sleepers: count * SLEEPER_PITCH },
                ])
            ),
        };
    }
}

/**
 * Where a rail meets a frog: `gap` is the space to the other rail's running
 * face, which falls through 0 at the crossing.
 */
function crossing(
    gap: (s: number) => number | null,
    end: number
): Crossing | null {
    const throat = falls(gap, FLANGEWAY, 0, end);
    if (throat === null) return null;
    const nose = falls(gap, -FROG.nose, throat, end);
    if (nose === null) return null;
    const spread = falls(
        gap,
        -WING_SPREAD,
        nose,
        Math.min(end, nose + WING_MAX)
    );
    const wingEnd = Math.max(nose + FROG.wing, spread ?? nose + WING_MAX);
    return wingEnd > end
        ? null
        : { throat, nose, wingEnd, spread: FROG.flareSpread };
}

/**
 * Shorten the wing rail beside `face` to end before it stands in the way of
 * `others`, without its flare where even that is too wide. False if it can't
 * reach the frog's nose.
 */
function fitWing(face: Face, others: readonly Face[], c: Crossing): boolean {
    const inward = face.hand === LEFT ? RIGHT : LEFT;
    const fits = (s: number, end: number, spread: number) => {
        const p = face.at(s);
        const far = FLANGEWAY + flare(s, end, spread) + RAIL.head;
        return others.every(other => {
            const found = other.abreast(p);
            if (found === null) return true;
            const away = found.left * inward;
            // Wheels run along the other rail's near side, or its head is there.
            const keep = other.hand === inward ? FLANGEWAY : RAIL.head;
            return away < 0 || away > far + keep;
        });
    };
    for (const spread of [c.spread, 0]) {
        for (let end = c.wingEnd; end >= c.nose; end -= 0.1) {
            const along = stations(c.throat, end, 0.2);
            if (!along.every(s => fits(s, end, spread))) continue;
            c.wingEnd = end;
            c.spread = spread;
            return true;
        }
    }
    return false;
}

/**
 * The branches sorted left to right, and how far they need following: until
 * each has sleepers of its own. Null if they don't leave the joint together,
 * cross each other on the way or never part by a gauge.
 */
function leftToRight(
    given: readonly TurnoutBranch[],
    gauge: number,
    length: number
): { ordered: TurnoutBranch[]; reach: number } | null {
    const start = given[0]!.path.at(0);
    const together = given.every(b => {
        const p = b.path.at(0);
        return p.hx * start.hx + p.hy * start.hy > 0.99;
    });
    if (!together) return null;
    const limit = Math.min(MAX_REACH, ...given.map(b => b.limit));
    let reach = 0;
    let sorted: { branch: TurnoutBranch; left: number }[] = [];
    const seen: Map<TurnoutBranch, number>[] = [];
    let apart = 0;
    while (reach < limit && apart < length + SLEEPER_GAP) {
        reach = Math.min(limit, reach + 1);
        sorted = given
            .map(branch => {
                const p = branch.path.at(reach);
                return {
                    branch,
                    left:
                        (p.x - start.x) * -start.hy +
                        (p.y - start.y) * start.hx,
                };
            })
            .sort((a, b) => b.left - a.left);
        seen.push(new Map(sorted.map(b => [b.branch, b.left])));
        apart = Math.min(
            ...sorted.slice(1).map((b, i) => sorted[i]!.left - b.left)
        );
    }
    if (apart < gauge) return null;
    const crosses = seen.some(left =>
        sorted
            .slice(1)
            .some(
                (b, i) =>
                    left.get(b.branch)! - left.get(sorted[i]!.branch)! >
                    MAX_STRAY
            )
    );
    if (crosses) return null;
    return {
        ordered: sorted.map(b => b.branch),
        // The last frog's wing and guard rails may run past this.
        reach: reach + WING_MAX,
    };
}

/** The branch that strays least from the joint's heading; ties go to the lower number. */
function straightest(ordered: readonly TurnoutBranch[]): number {
    const s = Math.min(10, ...ordered.map(b => b.limit));
    const stray = ordered.map(({ path }) => {
        const a = path.at(0);
        const p = path.at(s);
        return Math.abs((p.x - a.x) * -a.hy + (p.y - a.y) * a.hx);
    });
    let best = 0;
    for (let i = 1; i < ordered.length; i++) {
        const less = stray[i]! - stray[best]!;
        if (
            less < -0.01 ||
            (less < 0.01 && ordered[i]!.segment < ordered[best]!.segment)
        )
            best = i;
    }
    return best;
}

/** The segments leaving `joint` on `side`, by the joint each leads to. */
function branchesAt(
    graph: TrackGraph,
    joint: number,
    side: JointSide
): { segment: number; far: number }[] {
    const at = graph.getJoint(joint);
    if (at === null) return [];
    const found: { segment: number; far: number }[] = [];
    for (const far of at.direction[side]) {
        const segment = at.connections.get(far);
        if (segment !== undefined) found.push({ segment, far });
    }
    return found;
}

/** The side of `joint` where `segment` is a turnout's branch, if it is one. */
export function turnoutSideOf(
    graph: TrackGraph,
    joint: number,
    segment: number
): JointSide | null {
    for (const side of ['tangent', 'reverseTangent'] as const) {
        const branches = branchesAt(graph, joint, side);
        if (branches.length > 1 && branches.some(b => b.segment === segment))
            return side;
    }
    return null;
}

/**
 * The turnout on one side of a joint, or null where there is none or it can't
 * be built. A branch that ends in another turnout's branches, as a crossover's
 * does, is shared half and half.
 */
export function readTurnout(
    graph: TrackGraph,
    joint: number,
    side: JointSide
): TurnoutPlan | null {
    const found = branchesAt(graph, joint, side);
    if (found.length < 2) return null;
    const branches: TurnoutBranch[] = [];
    for (const { segment, far } of found) {
        const data = graph.trackCurveManager.getTrackSegmentWithJoints(segment);
        if (data === null) return null;
        const path = new SegmentPath(
            data.curve,
            data.elevation,
            data.t0Joint !== joint
        );
        branches.push({
            segment,
            path,
            gauge: data.gauge,
            slab: data.trackStyle === 'slab',
            limit:
                turnoutSideOf(graph, far, segment) === null
                    ? path.length
                    : path.length / 2,
        });
    }
    return planTurnout(branches);
}
