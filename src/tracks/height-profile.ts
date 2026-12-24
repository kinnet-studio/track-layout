/**
 * The heights of a segment, in metres, at t = 0 and t = 1, and the slopes the
 * track has there: its rise for each metre from t = 0 towards t = 1. Where a
 * slope is missing the segment goes straight up to that end.
 */
export type SegmentHeights = {
    from: number;
    to: number;
    startSlope?: number;
    endSlope?: number;
};

/** The radius that track bends with, from one slope to another (m). */
const RADIUS = 2000;
/** The most of a segment that the bend at one of its ends takes. */
const SHARE = 1 / 4;

/**
 * How high track runs along a segment, by distance from its t = 0. It bends
 * from the slope at each end to a steady one between, so that it meets the
 * next segment without a corner. It never leaves the heights of the ends as
 * long as their slopes aren't steeper than the segment, or against it.
 */
export class HeightProfile {
    /** The slope between the bends. */
    private readonly _steady: number;
    /** How far the bends reach from t = 0 and from t = 1. */
    private readonly _start: number;
    private readonly _end: number;

    constructor(
        readonly length: number,
        private readonly _heights: SegmentHeights
    ) {
        const { from, to, startSlope, endSlope } = _heights;
        const mean = length > 0 ? (to - from) / length : 0;
        const reach = (slope: number | undefined, steady: number) =>
            slope === undefined
                ? 0
                : Math.min(length * SHARE, RADIUS * Math.abs(steady - slope));
        // What the bends lose of the rise, the part between makes up for. The
        // bends reach further as it gets steeper; each round at least halves
        // what is left to find.
        let steady = mean;
        for (let i = 0; i < 60 && length > 0; i++) {
            const lost =
                reach(startSlope, steady) * (steady - (startSlope ?? steady)) +
                reach(endSlope, steady) * (steady - (endSlope ?? steady));
            const next = mean + lost / (2 * length);
            if (next === steady) break;
            steady = next;
        }
        this._steady = steady;
        this._start = reach(startSlope, steady);
        this._end = reach(endSlope, steady);
    }

    heightAt(s: number): number {
        const { from, to, startSlope = 0, endSlope = 0 } = this._heights;
        const left = this.length - s;
        if (s <= 0) return from;
        if (left <= 0) return to;
        const steady = this._steady;
        if (s < this._start) {
            const bend = (steady - startSlope) / (2 * this._start);
            return from + startSlope * s + bend * s * s;
        }
        if (left < this._end) {
            const bend = (steady - endSlope) / (2 * this._end);
            return to - endSlope * left - bend * left * left;
        }
        const bent = ((startSlope - steady) * this._start) / 2;
        return from + bent + steady * s;
    }

    /** The rise for each metre from t = 0 towards t = 1. */
    slopeAt(s: number): number {
        const { startSlope = 0, endSlope = 0 } = this._heights;
        const along = Math.min(this.length, Math.max(0, s));
        const left = this.length - along;
        const steady = this._steady;
        if (along < this._start)
            return startSlope + ((steady - startSlope) * along) / this._start;
        if (left < this._end)
            return endSlope + ((steady - endSlope) * left) / this._end;
        return steady;
    }
}
