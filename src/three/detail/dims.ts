/**
 * The detailed track's sizes, in metres. Heights are above the layout's
 * height, which is the top of the ballast.
 */

/**
 * How far the sleepers stand above the ballast. The ballast itself can't be
 * any lower: the orbit ground, a see-through plane at 0 m, would tint it.
 */
export const SLEEPER_TOP = 0.05;
export const SLEEPER_WIDTH = 0.24;
/** The pitch of the simple track's painted sleepers. */
export const SLEEPER_PITCH = 0.6;

/** A flat-bottomed rail, standing on the sleepers. */
export const RAIL = {
    height: 0.15,
    head: 0.065,
    foot: 0.127,
    web: 0.016,
    /** The head's depth, and the foot's at its edge and at the web. */
    headDepth: 0.04,
    footEdge: 0.012,
    footDepth: 0.03,
};
export const RAIL_TOP = SLEEPER_TOP + RAIL.height;

/** The support under each rail on slab track: along and across the track. */
export const SLAB_BLOCK = { along: 0.3, across: 0.36 };

/** The clear space a wheel's flange runs in. */
export const FLANGEWAY = 0.045;

/** Switch blades. */
export const BLADE = {
    /** The space beside the stock rail where a blade starts: its tip's width. */
    tip: 0.006,
    /** The space where a blade ends and the fixed closure rail starts. */
    heel: 0.17,
    /** How far an open blade's tip stands off its closed position. */
    throw: 0.15,
    /** How far the tip's top lies below the stock rail's. */
    drop: 0.014,
};

/** Frogs, wing rails and guard rails. */
export const FROG = {
    /** The nose's width where the V starts. */
    nose: 0.012,
    /** How far the wing rails run past the nose. */
    wing: 1.6,
    /** The flangeways' depth below the rail top. */
    depth: 0.05,
    /** A guard rail's reach before and past the nose. */
    guardBefore: 1.9,
    guardAfter: 1.3,
    /** The length and spread of a guard or wing rail's flared end. */
    flare: 0.4,
    flareSpread: 0.05,
};

/**
 * A sleeper's length for a gauge: 2.0 m at 1067 mm and 2.4 m at 1435 mm, and
 * in proportion between and beyond, but always past the rails' feet.
 */
export function sleeperLength(gauge: number): number {
    const length = 2 + ((gauge - 1.067) * 0.4) / (1.435 - 1.067);
    return Math.max(length, gauge + 2 * RAIL.foot + 0.1);
}
