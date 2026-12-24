import { Box3, type Scene, Vector3 } from 'three';

import type { TrackGraph } from '../../tracks/track.js';
import type { TrackMaterials } from '../materials.js';
import { type BatchHandle, SegmentBatch } from '../segment-batch.js';
import { SLEEPER_PITCH, SLEEPER_WIDTH } from './dims.js';
import { SegmentPath } from './segment-path.js';
import { DetailMesh, addSleeper, plainRailRows } from './track-mesh.js';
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
/** How long one update may go on building (ms). It always builds something. */
const BUILD_MS = 4;
/** How far track reaches to the sides of its centreline, at most (m). */
const MARGIN = 2.5;

/** What a piece of detail is worked out from; a change to any of it is one to the piece. */
type Depends = { segments: Set<number>; joints: Set<number> };

/** The detail built, and dropped, at once: a stretch of a segment, or a turnout. */
type Piece = {
    box: Box3;
    build: (rails: DetailMesh, sleepers: DetailMesh) => void;
    drawn: { rails?: BatchHandle; sleepers?: BatchHandle } | null;
};

/** A segment near the camera, cut into stretches between its turnouts. */
type LaidSegment = { depends: Depends; stretches: Piece[] };

type Turnout = {
    depends: Depends;
    branches: number[];
    /** Null where the turnout can't be built, and its branches stay plain. */
    plan: TurnoutPlan | null;
    piece: Piece | null;
};

/** The nearest thing left to do: draw a piece, or cut up a segment first. */
type Work = { distance: number } & (
    | { piece: Piece; segment?: undefined }
    | { segment: number; piece?: undefined }
);

/**
 * Detailed track around the camera, in two batched meshes. Track is built
 * nearest first as it comes into range, a few milliseconds a frame, and
 * dropped as it leaves. `uDetailRadius` never reaches past what is built.
 */
export class TrackDetail {
    readonly sleepers: SegmentBatch;
    readonly rails: SegmentBatch;
    private readonly _laid = new Map<number, LaidSegment>();
    private readonly _turnouts = new Map<string, Turnout>();
    /** Segments changed since the last update. */
    private readonly _changed = new Set<number>();

    constructor(
        private readonly _graph: TrackGraph,
        private readonly _materials: TrackMaterials,
        scene: Scene
    ) {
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
     * Build and drop detail for a camera at `camera`, given every segment and
     * its box. Whether more is left to build for the next frame.
     */
    update(
        camera: Vector3,
        segments: Iterable<readonly [number, Box3]>
    ): boolean {
        this._forgetChanged();
        const work: Work[] = [];
        const consider = (piece: Piece) => {
            const distance = piece.box.distanceToPoint(camera);
            if (piece.drawn === null) {
                if (distance < BUILD_RADIUS) work.push({ distance, piece });
            } else if (distance > DROP_RADIUS) {
                this._drop(piece);
            }
        };

        for (const [n, box] of segments) {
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
        for (const [key, turnout] of this._turnouts) {
            if (!turnout.branches.some(n => this._laid.has(n))) {
                this._forgetTurnout(key, turnout);
            } else if (turnout.piece !== null) {
                consider(turnout.piece);
            }
        }

        const nearestLast = () => work.sort((a, b) => b.distance - a.distance);
        nearestLast();
        const start = performance.now();
        while (work.length > 0) {
            const next = work.pop()!;
            if (next.piece !== undefined) {
                this._draw(next.piece);
            } else {
                this._open(next.segment).forEach(consider);
                nearestLast();
            }
            if (performance.now() - start >= BUILD_MS) break;
        }
        const nearestLeft = work[work.length - 1]?.distance ?? Infinity;
        this._materials.uniforms.uDetailRadius.value = Math.min(
            DETAIL_RADIUS,
            nearestLeft
        );
        return work.length > 0;
    }

    dispose(): void {
        this._materials.uniforms.uDetailRadius.value = 0;
        for (const batch of [this.sleepers, this.rails]) {
            batch.mesh.removeFromParent();
            batch.dispose();
        }
        this._laid.clear();
        this._turnouts.clear();
        this._changed.clear();
    }

    /** Drop everything worked out from a segment that changed. */
    private _forgetChanged(): void {
        if (this._changed.size === 0) return;
        const joints = new Set<number>();
        for (const n of this._changed) {
            const segment =
                this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
            if (segment === null) continue;
            joints.add(segment.t0Joint);
            joints.add(segment.t1Joint);
        }
        const stale = (depends: Depends) =>
            [...depends.segments].some(n => this._changed.has(n)) ||
            [...depends.joints].some(j => joints.has(j));
        const branches = new Set<number>();
        for (const [key, turnout] of this._turnouts) {
            if (!stale(turnout.depends)) continue;
            this._forgetTurnout(key, turnout);
            for (const n of turnout.branches) branches.add(n);
        }
        for (const [n, laid] of this._laid) {
            if (branches.has(n) || stale(laid.depends)) this._close(n);
        }
        this._changed.clear();
    }

    /** Cut segment `n` into pieces, and return them with its new turnouts'. */
    private _open(n: number): Piece[] {
        const segment =
            this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
        if (segment === null) return [];
        const joints = [segment.t0Joint, segment.t1Joint] as const;
        const path = new SegmentPath(segment.curve, segment.elevation);
        const pieces: Piece[] = [];
        const [start, end] = joints.map(joint => {
            const side = turnoutSideOf(this._graph, joint, n);
            if (side === null) return { rails: 0, sleepers: 0 };
            const known = this._turnouts.get(turnoutKey(joint, side));
            const turnout = known ?? this._planTurnout(joint, side);
            // One already known is in the update's work, or drawn.
            if (known === undefined && turnout.piece !== null) {
                pieces.push(turnout.piece);
            }
            return turnout.plan?.claims.get(n) ?? { rails: 0, sleepers: 0 };
        }) as [Claim, Claim];
        const deadEnd = joints.map(
            joint => this._graph.getJoint(joint)?.connections.size === 1
        ) as [boolean, boolean];

        const { gauge } = segment;
        const slab = segment.trackStyle === 'slab';
        const railsFrom = start.rails;
        const railsTo = path.length - end.rails;
        const sleepers = evenly(start.sleepers, path.length - end.sleepers);
        const count = Math.max(1, Math.ceil(path.length / STRETCH - 1e-6));
        const stretches = Array.from({ length: count }, (_, i): Piece => {
            const from = (path.length * i) / count;
            const to = (path.length * (i + 1)) / count;
            return {
                box: boxAround(path, from, to),
                drawn: null,
                build: (rails, supports) => {
                    const a = Math.max(from, railsFrom);
                    const b = Math.min(to, railsTo);
                    const caps = {
                        start: i === 0 && deadEnd[0],
                        end: i === count - 1 && deadEnd[1],
                    };
                    if (b - a > 1e-3) {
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
        this._laid.set(n, {
            depends: dependsOn(this._graph, joints),
            stretches,
        });
        pieces.push(...stretches);
        return pieces;
    }

    private _close(n: number): void {
        const laid = this._laid.get(n);
        if (laid === undefined) return;
        this._laid.delete(n);
        for (const piece of laid.stretches) this._drop(piece);
    }

    private _planTurnout(joint: number, side: JointSide): Turnout {
        const at = this._graph.getJoint(joint)!;
        const ends = [...at.direction[side]];
        const plan = readTurnout(this._graph, joint, side);
        const turnout: Turnout = {
            // A branch's far joint decides how much of it the turnout gets.
            depends: dependsOn(this._graph, [joint, ...ends]),
            branches: ends.map(end => at.connections.get(end)!),
            plan,
            piece:
                plan === null
                    ? null
                    : turnoutPiece(plan, at.connections.size === ends.length),
        };
        this._turnouts.set(turnoutKey(joint, side), turnout);
        return turnout;
    }

    private _forgetTurnout(key: string, turnout: Turnout): void {
        this._turnouts.delete(key);
        if (turnout.piece !== null) this._drop(turnout.piece);
    }

    private _draw(piece: Piece): void {
        const rails = new DetailMesh({ running: true });
        const sleepers = new DetailMesh();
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

const turnoutKey = (joint: number, side: JointSide) => `${joint} ${side}`;

type Claim = { rails: number; sleepers: number };

/** The joints, and every segment that meets one of them. */
function dependsOn(graph: TrackGraph, joints: readonly number[]): Depends {
    const segments = new Set<number>();
    for (const joint of joints) {
        const connections = graph.getJoint(joint)?.connections;
        for (const n of connections?.values() ?? []) segments.add(n);
    }
    return { segments, joints: new Set(joints) };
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

/**
 * A turnout's rails, frog floors and long sleepers. `deadEnd` for one with no
 * track before its blades.
 */
function turnoutPiece(plan: TurnoutPlan, deadEnd: boolean): Piece {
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
                rails.rail(rows, kind !== 'guard', {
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
