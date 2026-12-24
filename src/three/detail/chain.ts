import type { TrackGraph } from '../../tracks/track.js';
import type { PathPoint, SegmentPath } from './segment-path.js';
import type { TrackPaths } from './track-paths.js';
import { type JointSide, branchesAt, straightest } from './turnout.js';

/** Part of a segment, by distance from its t = 0. */
export type Span = { from: number; to: number };

/** One segment of a chain, from `start` on along the chain. */
type Link = {
    segment: number;
    path: SegmentPath;
    start: number;
    /** Whether the chain runs from the segment's t = 1 to its t = 0. */
    reversed: boolean;
};

/** The side of `joint` that segment `n` is on, or null if it isn't there. */
export function sideOf(
    graph: TrackGraph,
    joint: number,
    n: number
): JointSide | null {
    for (const side of ['tangent', 'reverseTangent'] as const) {
        if (branchesAt(graph, joint, side).some(b => b.segment === n))
            return side;
    }
    return null;
}

/**
 * A segment carried on past both its ends, along the straightest track at each
 * joint. Distances are from the segment's t = 0, so they go below 0 before it
 * and past its length after it.
 */
export class Chain {
    readonly length: number;
    private readonly _links: Link[];
    private _openStart = true;
    private _openEnd = true;

    constructor(
        private readonly _graph: TrackGraph,
        private readonly _paths: TrackPaths,
        readonly segment: number
    ) {
        const path = _paths.path(segment)!;
        this.length = path.length;
        this._links = [{ segment, path, start: 0, reversed: false }];
    }

    /** How far the chain goes, looking no further than `by` past its segment. */
    reach(by: number): Span {
        const { _links: links } = this;
        while (this._openStart && links[0]!.start > -by) this._extend(false);
        const end = () => {
            const last = links[links.length - 1]!;
            return last.start + last.path.length;
        };
        while (this._openEnd && end() < this.length + by) this._extend(true);
        return {
            from: Math.max(-by, links[0]!.start),
            to: Math.min(this.length + by, end()),
        };
    }

    /** The point at `s`, which must be within a reach asked for before. */
    at(s: number): PathPoint {
        const links = this._links;
        let i = links.length - 1;
        while (i > 0 && links[i]!.start > s) i--;
        const { path, start } = links[i]!;
        const p = path.at(s - start);
        p.s += start;
        return p;
    }

    /** The segments under `from`…`to`, and which part of each. */
    under(from: number, to: number): [segment: number, span: Span][] {
        const parts: [number, Span][] = [];
        for (const { segment, path, start, reversed } of this._links) {
            const a = Math.max(0, from - start);
            const b = Math.min(path.length, to - start);
            if (b - a < 1e-6) continue;
            parts.push([
                segment,
                reversed
                    ? { from: path.length - b, to: path.length - a }
                    : { from: a, to: b },
            ]);
        }
        return parts;
    }

    private _extend(onward: boolean): void {
        const links = this._links;
        const last = links[onward ? links.length - 1 : 0]!;
        const next = this._next(last, onward);
        if (next === null) {
            if (onward) this._openEnd = false;
            else this._openStart = false;
        } else if (onward) {
            links.push({ ...next, start: last.start + last.path.length });
        } else {
            links.unshift({ ...next, start: last.start - next.path.length });
        }
    }

    /** The straightest track past the end, or the start, of `link`. */
    private _next(link: Link, onward: boolean): Omit<Link, 'start'> | null {
        const curves = this._graph.trackCurveManager;
        const data = curves.getTrackSegmentWithJoints(link.segment)!;
        const joint = onward !== link.reversed ? data.t1Joint : data.t0Joint;
        const side = sideOf(this._graph, joint, link.segment);
        if (side === null) return null;
        const far = side === 'tangent' ? 'reverseTangent' : 'tangent';
        const branches = branchesFrom(this._graph, this._paths, joint, far);
        if (branches.length === 0) return null;
        const { segment, reversed } = branches[straightest(branches)]!;
        // A branch runs away from the joint, but the chain comes to its start.
        const backwards = reversed === onward;
        return {
            segment,
            path: this._paths.path(segment, backwards)!,
            reversed: backwards,
        };
    }
}

/** A segment leaving a joint; `path` runs from the joint. */
export type Branch = {
    segment: number;
    path: SegmentPath;
    /** Whether it leaves from the segment's t = 1. */
    reversed: boolean;
    limit: number;
};

/** The segments leaving `joint` on `side`. */
export function branchesFrom(
    graph: TrackGraph,
    paths: TrackPaths,
    joint: number,
    side: JointSide
): Branch[] {
    return branchesAt(graph, joint, side).map(({ segment }) => {
        const { t0Joint } =
            graph.trackCurveManager.getTrackSegmentWithJoints(segment)!;
        const reversed = t0Joint !== joint;
        const path = paths.path(segment, reversed)!;
        return { segment, path, reversed, limit: path.length };
    });
}
