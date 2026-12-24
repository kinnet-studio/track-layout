import { branchesFrom, sideOf, straightOn } from '../detail/chain.js';
import type { PathPoint } from '../detail/segment-path.js';
import type { Site } from './site.js';

/** A viaduct's part of a segment, `start` metres along a line. */
export type LinePart = {
    segment: number;
    from: number;
    to: number;
    start: number;
    /** Whether the line runs from the segment's t = 1 to its t = 0. */
    reversed: boolean;
};

/**
 * What a line ends at: an abutment; the end of the track; or a joint where
 * another line goes on. A loop's ends are one place, at some joint of it.
 */
export type LineEnd = 'abutment' | 'open' | 'branch' | 'loop';

/** A viaduct followed along the straightest track, as far as it goes. */
export type Line = {
    parts: LinePart[];
    length: number;
    start: LineEnd;
    end: LineEnd;
};

/** Segment `n`'s place on `line`: metres along it, or null if it isn't on it. */
export function placeOn(line: Line, n: number, s: number): number | null {
    for (const { segment, from, to, start, reversed } of line.parts) {
        if (segment === n && s >= from - 1e-6 && s <= to + 1e-6)
            return start + (reversed ? to - s : s - from);
    }
    return null;
}

/** The part of `line` at `along`, and where on its segment that is. */
export function lineAt(
    line: Line,
    along: number
): { part: LinePart; s: number } {
    const { parts } = line;
    let i = parts.length - 1;
    while (i > 0 && parts[i]!.start > along) i--;
    const part = parts[i]!;
    const into = Math.min(part.to - part.from, Math.max(0, along - part.start));
    return { part, s: part.reversed ? part.to - into : part.from + into };
}

/** A viaduct's run, and a way to tell it from the others. */
type Run = { key: string; segment: number; from: number; to: number };

/**
 * The lines that the viaducts of `segments` make up, longest first. They don't
 * depend on which way the track was laid, or on where it is split.
 */
export function linesOf(site: Site, segments: Iterable<number>): Line[] {
    const runs: Run[] = [];
    for (const segment of [...segments].sort((a, b) => a - b)) {
        site.runs(segment).forEach(({ kind, from, to }, i) => {
            if (kind === 'viaduct')
                runs.push({ key: `${segment} ${i}`, segment, from, to });
        });
    }
    const left = new Map(runs.map(run => [run.key, run]));
    const lines: Line[] = [];
    for (const run of runs) {
        if (!left.delete(run.key)) continue;
        const parts: Omit<LinePart, 'start'>[] = [{ ...run, reversed: false }];
        const follow = (onward: boolean): LineEnd => {
            for (;;) {
                const last = parts[onward ? parts.length - 1 : 0]!;
                const next = goOn(site, last, onward !== last.reversed);
                if (typeof next === 'string') return next;
                const key = `${next.segment} ${next.run}`;
                if (onward && key === run.key && !next.atEnd) return 'loop';
                const found = left.get(key);
                // Into its own side, or into what another line has taken.
                if (found === undefined) return 'branch';
                left.delete(key);
                const { segment, from, to } = found;
                const part = {
                    segment,
                    from,
                    to,
                    reversed: next.atEnd === onward,
                };
                if (onward) parts.push(part);
                else parts.unshift(part);
            }
        };
        const end = follow(true);
        const start = end === 'loop' ? end : follow(false);
        lines.push(oneWay(site, parts, start, end));
    }
    const first = new Map(
        lines.map(line => {
            const { part, s } = lineAt(line, 0);
            return [line, site.path(part.segment).at(s)];
        })
    );
    return lines.sort(
        (a, b) =>
            Math.round((b.length - a.length) * 100) ||
            before(first.get(a)!, first.get(b)!)
    );
}

/** What comes after the end, or the start, of a run. */
function goOn(
    site: Site,
    { segment, from, to }: Omit<LinePart, 'start'>,
    atEnd: boolean
): LineEnd | { segment: number; run: number; atEnd: boolean } {
    const { graph, paths } = site;
    const { length } = site.path(segment);
    if (atEnd ? to < length : from > 0) return 'abutment';
    const { t0Joint, t1Joint } =
        graph.trackCurveManager.getTrackSegmentWithJoints(segment)!;
    const joint = atEnd ? t1Joint : t0Joint;
    const side = sideOf(graph, joint, segment);
    if (side === null) return 'open';
    const far = side === 'tangent' ? 'reverseTangent' : 'tangent';
    const beyond = branchesFrom(graph, paths, joint, far);
    if (beyond.length === 0) return 'open';
    // Of the tracks on either side, the two straightest make one line.
    const own = branchesFrom(graph, paths, joint, side);
    const main = straightOn(graph, paths, own);
    if (main.segment !== segment || main.reversed !== atEnd) return 'branch';
    const next = straightOn(graph, paths, beyond);
    const runs = site.runs(next.segment);
    const run = next.reversed ? runs.length - 1 : 0;
    if (runs[run]!.kind !== 'viaduct') return 'abutment';
    return { segment: next.segment, run, atEnd: next.reversed };
}

/** The line with its parts in place, from its west end, or else its south. */
function oneWay(
    site: Site,
    parts: readonly Omit<LinePart, 'start'>[],
    start: LineEnd,
    end: LineEnd
): Line {
    const put = (parts: readonly Omit<LinePart, 'start'>[]) => {
        let length = 0;
        const placed = parts.map(part => {
            const at = length;
            length += part.to - part.from;
            return { ...part, start: at };
        });
        return { parts: placed, length };
    };
    const line: Line = { ...put(parts), start, end };
    const at = (along: number) => {
        const { part, s } = lineAt(line, along);
        return site.path(part.segment).at(s);
    };
    if (before(at(0), at(line.length)) <= 0) return line;
    const back = [...parts]
        .reverse()
        .map(part => ({ ...part, reversed: !part.reversed }));
    return { ...put(back), start: end, end: start };
}

function before(p: PathPoint, q: PathPoint): number {
    const nearer = (a: number, b: number) =>
        Math.abs(a - b) > 0.01 ? a - b : 0;
    return nearer(p.x, q.x) || nearer(p.y, q.y);
}
