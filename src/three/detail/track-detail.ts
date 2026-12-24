import { Box3, type Scene, Vector3 } from 'three';

import type { TrackGraph } from '../../tracks/track.js';
import type { TrackMaterials } from '../materials.js';
import { type BatchHandle, SegmentBatch } from '../segment-batch.js';
import { type Span, branchesFrom } from './chain.js';
import { COARSE, SLEEPER_PITCH, SLEEPER_WIDTH } from './dims.js';
import { type JunctionPlan, planningJunction } from './junction-plan.js';
import { type Junction, Junctions, turnoutKey } from './junctions.js';
import type { SegmentPath } from './segment-path.js';
import { DetailMesh, addSleeper, plainRailRows } from './track-mesh.js';
import { TrackPaths } from './track-paths.js';
import {
    type JointSide,
    type TurnoutPlan,
    readTurnout,
    turnoutSideOf,
} from './turnout.js';

/** How far from the camera the detail reaches (m). */
export const DETAIL_RADIUS = 150;
/** Built a little ahead, and kept a little longer, than it shows (m). */
const BUILD_RADIUS = 165;
const DROP_RADIUS = 195;
/** Plain track is built in stretches at most this long (m). */
const STRETCH = 30;
/** About how many rail sections a part of a junction has at most. */
const SECTIONS = 400;
/**
 * How long one update may go on building: a share of the time since the last,
 * within limits (ms). Where the frames are slow to draw, building only a little
 * in each would take many of them. It always builds something.
 */
const BUILD = { share: 0.25, least: 4, most: 16 };
/** After an edit to more segments than this, everything is built again. */
const MANY = 50;
/** How far track reaches to the sides of its centreline, at most (m). */
const MARGIN = 2.5;

/** What a piece of detail is worked out from; a change to any of it is one to the piece. */
type Depends = { segments: Set<number>; joints: Set<number> };

/** The detail built, and dropped, at once: a stretch of a segment, a turnout or a junction. */
type Piece = {
    box: Box3;
    build: (rails: DetailMesh, sleepers: DetailMesh) => void;
    drawn: {
        rails?: BatchHandle;
        sleepers?: BatchHandle;
        coarse: boolean;
    } | null;
};

/** The parts of a segment that a turnout or a junction draws, not the segment. */
type Claim = { rails: Span[]; sleepers: Span[] };

/** A segment near the camera, cut into stretches of plain track. */
type LaidSegment = {
    depends: Depends;
    stretches: Piece[];
    /** The keys of the turnouts and junctions it is a part of. */
    parts: string[];
};

/** A turnout, or a junction of tracks that cross. */
type Assembly = {
    depends: Depends;
    /** The laid segments that are a part of it. It goes when there are none. */
    laid: Set<number>;
    claims: Map<number, Claim>;
    /** Null where it can't be built, and its tracks stay plain. */
    pieces: Piece[] | null;
};

/** Something to do: draw a piece, perhaps again, or cut up a segment first. */
type Work = { distance: number } & (
    | { piece: Piece; segment?: undefined }
    | { segment: number; piece?: undefined }
);

/**
 * Detailed track around the camera, in two batched meshes. Track is built
 * nearest first as it comes into range, a few milliseconds a frame, and
 * dropped as it leaves. `uDetailRadius` never reaches past what is built.
 *
 * Further off it is drawn coarse (`COARSE`), and again, fine, as it nears.
 */
export class TrackDetail {
    readonly sleepers: SegmentBatch;
    readonly rails: SegmentBatch;
    private readonly _laid = new Map<number, LaidSegment>();
    private readonly _assemblies = new Map<string, Assembly>();
    private readonly _paths: TrackPaths;
    private readonly _junctions: Junctions;
    /** The junctions being planned, and those planned but not laid yet. */
    private readonly _planning = new Map<
        string,
        Generator<void, JunctionPlan | null>
    >();
    private readonly _planned = new Map<string, JunctionPlan | null>();
    /** When the last update was, if it left more to build. */
    private _building: number | null = null;
    /** Segments changed since the last update. */
    private readonly _changed = new Set<number>();

    /** `boxes` gives every segment and its box, as they are when it is called. */
    constructor(
        private readonly _graph: TrackGraph,
        private readonly _materials: TrackMaterials,
        private readonly _boxes: () => Iterable<readonly [number, Box3]>,
        scene: Scene
    ) {
        this._paths = new TrackPaths(_graph, _boxes);
        this._junctions = new Junctions(_graph, this._paths);
        const capacity = { vertices: 65536, indices: 131072, instances: 256 };
        this.sleepers = new SegmentBatch(
            _materials.detailSleepers,
            'batch:detailSleepers',
            capacity
        );
        this.rails = new SegmentBatch(
            _materials.detailRails,
            'batch:detailRails',
            capacity
        );
        scene.add(this.sleepers.mesh, this.rails.mesh);
    }

    /** Segment `n` was added, rebuilt or removed. The next update follows it. */
    segmentChanged(n: number): void {
        this._changed.add(n);
    }

    /**
     * Build and drop detail for a camera at `camera`, where a pixel covers
     * `pixel` metres of what is a metre away. Whether more is left to build
     * for the next frame. It builds for `share` of the usual time.
     */
    update(camera: Vector3, pixel: number, share = 1): boolean {
        this._forgetChanged();
        const fine = COARSE.pixel / pixel;
        const work: Work[] = [];
        /** Drawn finer than they need be: that only costs time. */
        const tooFine: Work[] = [];
        const consider = (piece: Piece) => {
            const distance = piece.box.distanceToPoint(camera);
            if (piece.drawn === null) {
                if (distance < BUILD_RADIUS) work.push({ distance, piece });
            } else if (distance > DROP_RADIUS) {
                this._drop(piece);
            } else if (piece.drawn.coarse) {
                if (distance < fine) work.push({ distance, piece });
            } else if (distance > COARSE.keep * fine) {
                tooFine.push({ distance, piece });
            }
        };

        for (const [n, box] of this._boxes()) {
            const distance = box.distanceToPoint(camera);
            const laid = this._laid.get(n);
            if (laid === undefined) {
                if (distance < BUILD_RADIUS)
                    work.push({ distance, segment: n });
            } else if (distance > DROP_RADIUS) {
                this._close(n);
            } else {
                laid.stretches.forEach(consider);
            }
        }
        for (const { pieces } of this._assemblies.values())
            pieces?.forEach(consider);

        const nearestLast = () => work.sort((a, b) => b.distance - a.distance);
        nearestLast();
        const now = performance.now();
        const since = now - (this._building ?? now);
        const until =
            now +
            share *
                Math.min(
                    BUILD.most,
                    Math.max(BUILD.least, BUILD.share * since)
                );
        while (work.length + tooFine.length > 0) {
            const next = (work.pop() ?? tooFine.pop())!;
            if (next.piece !== undefined) {
                this._draw(next.piece, next.distance > fine);
            } else if (this._plan(next.segment, until)) {
                this._open(next.segment).forEach(consider);
                nearestLast();
            } else {
                work.push(next);
            }
            if (performance.now() >= until) break;
        }
        let radius = DETAIL_RADIUS;
        for (const { distance, piece } of work) {
            // A piece to draw again shows as it is until then.
            if (!piece?.drawn) radius = Math.min(radius, distance);
        }
        this._materials.uniforms.uDetailRadius.value = radius;
        const more = work.length + tooFine.length > 0;
        this._building = more ? now : null;
        return more;
    }

    dispose(): void {
        this._materials.uniforms.uDetailRadius.value = 0;
        for (const batch of [this.sleepers, this.rails]) {
            batch.mesh.removeFromParent();
            batch.dispose();
        }
        this._laid.clear();
        this._assemblies.clear();
        this._planning.clear();
        this._planned.clear();
        this._changed.clear();
    }

    /** Drop everything worked out from a segment that changed. */
    private _forgetChanged(): void {
        const changed = [...this._changed];
        this._changed.clear();
        if (changed.length === 0) return;
        this._planning.clear();
        this._planned.clear();
        if (this._laid.size === 0 || changed.length > MANY) {
            for (const n of [...this._laid.keys()]) this._close(n);
            this._paths.clear();
            this._junctions.forget();
            return;
        }
        // Crossings come and go on segments that share no joint with the edit.
        const touched = this._paths.forget(changed);
        this._junctions.forget();
        const joints = new Set<number>();
        for (const n of changed) {
            const segment =
                this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
            if (segment === null) continue;
            joints.add(segment.t0Joint);
            joints.add(segment.t1Joint);
        }
        const isStale = (depends: Depends) =>
            [...depends.segments].some(n => touched.has(n)) ||
            [...depends.joints].some(j => joints.has(j));
        const stale = new Set(touched);
        for (const { depends, claims } of this._assemblies.values()) {
            if (!isStale(depends)) continue;
            for (const n of claims.keys()) stale.add(n);
        }
        for (const [n, { depends }] of this._laid) {
            if (isStale(depends)) stale.add(n);
        }
        // What is now one junction is laid together.
        for (const n of [...stale]) {
            for (const { windows } of this._junctions.at(n)) {
                for (const other of windows.keys()) stale.add(other);
            }
        }
        for (const n of stale) this._close(n);
    }

    /**
     * Get on with planning segment `n`'s junctions until there is no more time.
     * A large one takes several frames. Whether they are all planned.
     */
    private _plan(n: number, until: number): boolean {
        if (this._paths.path(n) === null) return true;
        for (const junction of this._junctions.at(n)) {
            const { key } = junction;
            if (this._assemblies.has(key) || this._planned.has(key)) continue;
            const planning =
                this._planning.get(key) ??
                planningJunction(
                    junction,
                    this._junctions,
                    this._paths,
                    this._graph
                );
            this._planning.set(key, planning);
            let step = planning.next();
            while (!step.done) {
                if (performance.now() >= until) return false;
                step = planning.next();
            }
            this._planning.delete(key);
            this._planned.set(key, step.value);
        }
        return true;
    }

    /** Cut segment `n` into pieces, and return them with its new assemblies'. */
    private _open(n: number): Piece[] {
        const segment =
            this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
        const path = this._paths.path(n);
        if (segment === null || path === null) return [];
        const pieces: Piece[] = [];
        const parts: string[] = [];
        const claimed: Claim = { rails: [], sleepers: [] };
        const depends = dependsOn(this._graph, [
            segment.t0Joint,
            segment.t1Joint,
        ]);
        /** Lay the segment as a part of an assembly. Whether it could be. */
        const join = (key: string, plan: () => Assembly): boolean => {
            let assembly = this._assemblies.get(key);
            if (assembly === undefined) {
                assembly = plan();
                this._assemblies.set(key, assembly);
                // One already known is in the update's work, or drawn.
                pieces.push(...(assembly.pieces ?? []));
            }
            assembly.laid.add(n);
            parts.push(key);
            const claim = assembly.claims.get(n);
            if (assembly.pieces !== null && claim !== undefined) {
                claimed.rails.push(...claim.rails);
                claimed.sleepers.push(...claim.sleepers);
            }
            return assembly.pieces !== null;
        };

        const taken = new Set<string>();
        for (const junction of this._junctions.at(n)) {
            if (join(junction.key, () => this._planJunction(junction))) {
                for (const key of junction.turnouts) taken.add(key);
            }
        }
        for (const joint of depends.joints) {
            const side = turnoutSideOf(this._graph, joint, n);
            if (side === null || taken.has(turnoutKey(joint, side))) continue;
            join(turnoutKey(joint, side), () => this._planTurnout(joint, side));
        }

        const { gauge } = segment;
        const slab = segment.trackStyle === 'slab';
        const [deadStart, deadEnd] = [segment.t0Joint, segment.t1Joint].map(
            joint => this._graph.getJoint(joint)?.connections.size === 1
        );
        const plain = between(claimed.rails, path.length);
        const sleepers = between(claimed.sleepers, path.length).flatMap(
            ({ from, to }) => evenly(from, to)
        );
        const count = Math.max(1, Math.ceil(path.length / STRETCH - 1e-6));
        const stretches = Array.from({ length: count }, (_, i): Piece => {
            const from = (path.length * i) / count;
            const to = (path.length * (i + 1)) / count;
            return {
                box: boxAround(path, from, to),
                drawn: null,
                build: (rails, supports) => {
                    for (const span of plain) {
                        const a = Math.max(from, span.from);
                        const b = Math.min(to, span.to);
                        if (b - a <= 1e-3) continue;
                        const caps = {
                            start: a === 0 && deadStart,
                            end: b === path.length && deadEnd,
                        };
                        for (const side of [1, -1] as const) {
                            rails.rail(
                                plainRailRows(path, side, gauge, a, b),
                                true,
                                caps
                            );
                        }
                    }
                    for (const s of sleepers) {
                        if (s < from || s >= to) continue;
                        addSleeper(supports, path, s, gauge, slab);
                    }
                },
            };
        });
        this._laid.set(n, { depends, stretches, parts });
        pieces.push(...stretches);
        return pieces;
    }

    private _close(n: number): void {
        const laid = this._laid.get(n);
        if (laid === undefined) return;
        this._laid.delete(n);
        for (const piece of laid.stretches) this._drop(piece);
        for (const key of laid.parts) {
            const assembly = this._assemblies.get(key)!;
            assembly.laid.delete(n);
            if (assembly.laid.size > 0) continue;
            this._assemblies.delete(key);
            assembly.pieces?.forEach(piece => this._drop(piece));
        }
    }

    private _planTurnout(joint: number, side: JointSide): Assembly {
        const at = this._graph.getJoint(joint)!;
        const ends = [...at.direction[side]];
        const plan = readTurnout(this._graph, joint, side);
        const claims = new Map<number, Claim>();
        for (const { segment, reversed, limit } of branchesFrom(
            this._graph,
            this._paths,
            joint,
            side
        )) {
            const reach = plan?.claims.get(segment);
            const span = (by = 0): Span[] => [
                reversed
                    ? { from: limit - by, to: limit }
                    : { from: 0, to: by },
            ];
            claims.set(segment, {
                rails: span(reach?.rails),
                sleepers: span(reach?.sleepers),
            });
        }
        return {
            // A branch's far joint decides how much of it the turnout gets.
            depends: dependsOn(this._graph, [joint, ...ends]),
            laid: new Set(),
            claims,
            pieces:
                plan === null
                    ? null
                    : [assembled(plan, at.connections.size === ends.length)],
        };
    }

    private _planJunction(junction: Junction): Assembly {
        const curves = this._graph.trackCurveManager;
        const joints = [...junction.windows.keys()].flatMap(n => {
            const { t0Joint, t1Joint } = curves.getTrackSegmentWithJoints(n)!;
            return [t0Joint, t1Joint];
        });
        const plan = this._planned.get(junction.key) ?? null;
        this._planned.delete(junction.key);
        const none: Claim = { rails: [], sleepers: [] };
        return {
            depends: dependsOn(this._graph, joints),
            laid: new Set(),
            claims:
                plan?.claims ??
                new Map([...junction.windows.keys()].map(n => [n, none])),
            pieces: plan && inParts(plan).map(part => assembled(part, false)),
        };
    }

    /** Draw `piece`, in place of how it is drawn now. */
    private _draw(piece: Piece, coarse: boolean): void {
        this._drop(piece);
        const rails = new DetailMesh({ running: true, coarse });
        const sleepers = new DetailMesh({ coarse });
        piece.build(rails, sleepers);
        const add = (mesh: DetailMesh, batch: SegmentBatch) => {
            if (mesh.empty) return undefined;
            const geometry = mesh.build();
            const handle = batch.add(geometry);
            geometry.dispose();
            return handle;
        };
        piece.drawn = {
            rails: add(rails, this.rails),
            sleepers: add(sleepers, this.sleepers),
            coarse,
        };
    }

    private _drop(piece: Piece): void {
        const { drawn } = piece;
        if (drawn === null) return;
        piece.drawn = null;
        if (drawn.rails) this.rails.remove(drawn.rails);
        if (drawn.sleepers) this.sleepers.remove(drawn.sleepers);
    }
}

/** The joints, and every segment that meets one of them. */
function dependsOn(graph: TrackGraph, joints: readonly number[]): Depends {
    const segments = new Set<number>();
    for (const joint of joints) {
        const connections = graph.getJoint(joint)?.connections;
        for (const n of connections?.values() ?? []) segments.add(n);
    }
    return { segments, joints: new Set(joints) };
}

/** What `claimed` leaves of a segment. */
function between(claimed: readonly Span[], length: number): Span[] {
    const left: Span[] = [];
    let from = 0;
    for (const span of [...claimed].sort((a, b) => a.from - b.from)) {
        if (span.from > from) left.push({ from, to: span.from });
        from = Math.max(from, span.to);
    }
    if (from < length) left.push({ from, to: length });
    return left;
}

/**
 * Where the sleepers stand between `from` and `to`: half a pitch in from each
 * end, with the pitch stretched to fit, so it carries on across a joint.
 */
function evenly(from: number, to: number): number[] {
    const count = Math.round((to - from) / SLEEPER_PITCH);
    if (count < 1) return [];
    return Array.from(
        { length: count },
        (_, i) => from + ((to - from) * (i + 0.5)) / count
    );
}

/** A box round the track from `from` to `to`. */
function boxAround(path: SegmentPath, from: number, to: number): Box3 {
    const box = new Box3();
    const steps = 4;
    for (let i = 0; i <= steps; i++) {
        const p = path.at(from + ((to - from) * i) / steps);
        box.expandByPoint(new Vector3(p.x, p.y, p.z));
    }
    return box.expandByScalar(MARGIN);
}

type Parts = Pick<TurnoutPlan, 'rails' | 'plates' | 'sleepers'>;

/**
 * A plan cut across its longer side, into parts about `STRETCH` long or, where
 * there is much in it, with about `SECTIONS` rail sections each.
 */
function inParts({ rails, plates, sleepers }: Parts): Parts[] {
    const box = new Box3();
    for (const { rows } of rails) {
        for (const r of rows) box.expandByPoint(new Vector3(r.x, r.y, r.z));
    }
    const size = box.getSize(new Vector3());
    const axis = size.x > size.y ? 'x' : 'y';
    const sections = rails.reduce((sum, { rows }) => sum + rows.length, 0);
    const count = Math.max(
        1,
        Math.round(size[axis] / STRETCH),
        Math.round(sections / SECTIONS)
    );
    const parts = Array.from({ length: count }, (): Parts => ({
        rails: [],
        plates: [],
        sleepers: [],
    }));
    const at = (x: number, y: number): Parts => {
        const u = ((axis === 'x' ? x : y) - box.min[axis]) / size[axis];
        const i = Math.floor(u * count);
        return parts[Math.min(count - 1, Math.max(0, i))]!;
    };
    for (const rail of rails) {
        const { x, y } = rail.rows[rail.rows.length >> 1]!;
        at(x, y).rails.push(rail);
    }
    for (const plate of plates) {
        const [x, y] = plate.left[0]!;
        at(x, y).plates.push(plate);
    }
    for (const sleeper of sleepers) {
        const { from, to } = sleeper;
        at((from.x + to.x) / 2, (from.y + to.y) / 2).sleepers.push(sleeper);
    }
    return parts.filter(p => p.rails.length + p.sleepers.length > 0);
}

/**
 * A plan's rails, frog floors and long sleepers. `deadEnd` for a turnout with
 * no track before its blades.
 */
function assembled(plan: Parts, deadEnd: boolean): Piece {
    const box = new Box3();
    for (const { rows } of plan.rails) {
        for (const r of rows) box.expandByPoint(new Vector3(r.x, r.y, r.z));
    }
    // The long sleepers run on well past the rails of a flat turnout.
    for (const { from, to, z } of plan.sleepers) {
        box.expandByPoint(new Vector3(from.x, from.y, z));
        box.expandByPoint(new Vector3(to.x, to.y, z));
    }
    return {
        box: box.expandByScalar(MARGIN),
        drawn: null,
        build: (rails, sleepers) => {
            for (const { kind, rows, caps } of plan.rails) {
                rails.rail(rows, kind !== 'guard' && kind !== 'check', {
                    ...caps,
                    ...(kind === 'stock' && { start: deadEnd }),
                });
            }
            for (const plate of plan.plates) {
                rails.plate(plate.left, plate.right);
            }
            for (const s of plan.sleepers) {
                sleepers.sleeper(s.from, s.to, s.z, s.slope, SLEEPER_WIDTH);
            }
        },
    };
}
