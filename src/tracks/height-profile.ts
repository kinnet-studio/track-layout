/** How a segment meets the track beyond one of its ends. */
export type SegmentEnd = {
    /** The rise there for each metre from t = 0 towards t = 1. */
    slope: number;
    /** How far from the end the segment may bend, in metres. */
    room: number;
};

/**
 * The heights of a segment, in metres, at t = 0 and t = 1, and how it meets
 * the track beyond them. It goes straight up to an end that has no `start` or
 * `end`.
 */
export type SegmentHeights = {
    from: number;
    to: number;
    start?: SegmentEnd;
    end?: SegmentEnd;
};

/** The radius that track bends with, from one slope to another (m). */
const RADIUS = 400;

/**
 * A bend from the slope at an end of a segment to the segment's own. It is
 * `turn` metres long and goes a third too far, which brings the track back to
 * the straight line between the segment's ends over twice as far again. From
 * there on it is as if there were no bend.
 */
type Bend = { turn: number; change: number };

/** `change` is how much steeper the segment is than its end, on the way in. */
function bendOf(length: number, change: number, room: number): Bend {
    const most = Math.min(room, length / 2) / 3;
    return {
        turn: Math.min(most, (RADIUS * 4 * Math.abs(change)) / 3),
        change,
    };
}

/** How far above the straight line the track is, `s` metres from the end. */
function offLine({ turn, change }: Bend, s: number): number {
    if (s < turn) return change * s * ((2 * s) / (3 * turn) - 1);
    const left = 3 * turn - s;
    return left > 0 ? (-change * left * left) / (12 * turn) : 0;
}

/** How much steeper than the straight line it is there. */
function steeper({ turn, change }: Bend, s: number): number {
    if (s < turn) return change * ((4 * s) / (3 * turn) - 1);
    const left = 3 * turn - s;
    return left > 0 ? (change * left) / (6 * turn) : 0;
}

/**
 * How high track runs along a segment, by distance from its t = 0. It is
 * straight, but bends near an end whose slope is another, so that it meets the
 * next segment without a corner. It stays between the heights of its ends as
 * long as their slopes aren't steeper than the segment, or against it, and is
 * then a third steeper than the straight line at most.
 */
export class HeightProfile {
    private readonly _slope: number;
    private readonly _start: Bend;
    private readonly _end: Bend;

    constructor(
        readonly length: number,
        private readonly _heights: SegmentHeights
    ) {
        const { from, to, start, end } = _heights;
        const slope = length > 0 ? (to - from) / length : 0;
        this._slope = slope;
        this._start = bendOf(
            length,
            slope - (start?.slope ?? slope),
            start?.room ?? 0
        );
        // The way in from t = 1 is the other way.
        this._end = bendOf(
            length,
            (end?.slope ?? slope) - slope,
            end?.room ?? 0
        );
    }

    /**
     * Where its bends turn and end, in order, by distance from t = 0. Between
     * them the slope changes evenly.
     */
    get bends(): number[] {
        const [start, end] = [this._start.turn, this._end.turn];
        const along = [start, 3 * start];
        const back = [this.length - 3 * end, this.length - end];
        return [...(start > 0 ? along : []), ...(end > 0 ? back : [])];
    }

    heightAt(s: number): number {
        const { from, to } = this._heights;
        const left = this.length - s;
        if (s <= 0) return from;
        if (left <= 0) return to;
        return s < left
            ? from + this._slope * s + offLine(this._start, s)
            : to - this._slope * left + offLine(this._end, left);
    }

    /** The rise for each metre from t = 0 towards t = 1. */
    slopeAt(s: number): number {
        const along = Math.min(this.length, Math.max(0, s));
        const left = this.length - along;
        return along < left
            ? this._slope + steeper(this._start, along)
            : this._slope - steeper(this._end, left);
    }
}
