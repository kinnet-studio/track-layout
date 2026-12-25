/**
 * The sizes, in metres, of what raised track stands on and sunken track runs
 * in. Heights above the ground, and depths below it, are the ballast top's,
 * which is the layout's height; a deck, an embankment or a cutting is measured
 * from its own top or floor, at the ballast's foot.
 */

/** From this height above the ground track stands on an embankment. */
export const EMBANKMENT_FROM = 0.35;
/** From this height above the ground track stands on a viaduct. */
export const VIADUCT_FROM = 1.5;
/** From this depth below the ground track runs in a cutting. */
export const CUTTING_FROM = 0.2;
/** A shorter stretch between two alike is like them. */
export const SHORT_RUN = 10;

/** Tracks whose heights differ by at most this share a deck. */
export const SAME_DECK = 0.3;
/**
 * So do tracks too close for a deck each, as a turnout's branches where one
 * climbs, up to this far apart in height: it slopes from one to the other.
 */
export const PARTING = 2;
/**
 * Tracks this far apart in height are clear of each other. A little closer
 * together, their decks already begin to widen over and under each other.
 */
export const CLEAR_ABOVE = 5.6;
export const WIDEN_FROM = 4.6;
/** Below this sine of the angle between them, tracks run alongside. */
export const ALONGSIDE = 0.5;

export const DECK = {
    /** From the track's centreline to the parapet's outer face. */
    half: 2.75,
    /** A neighbour's deck this much further away is joined all the same. */
    fill: 0.5,
    /** The least to a side where a track at another height is in the way. */
    least: 1.7,
    parapet: { height: 1, thickness: 0.2 },
    /** The wing's thickness at its edge and at the girder. */
    edge: 0.22,
    root: 0.4,
    wing: 1,
    /** How far the web leans in over the girder's full depth. */
    lean: 0.5,
    /** The most and least from the deck's top to the girder's underside. */
    depth: 1.8,
    shallowest: 0.6,
    /** The space kept between the girder and the ground. */
    offGround: 0.4,
};

/**
 * What a girder leaves a track under it: above its ballast, and beside it. It
 * gets thinner over the first `falling` metres that the track is a viaduct's
 * height below.
 */
export const ROOM = { above: 4.6, beside: 2, taper: 1 / 8, falling: 2 };

export const EMBANKMENT = {
    /** From the track's centreline to where the slope starts. */
    half: 1.7,
    /** A neighbour's embankment this much further away is joined level. */
    fill: 1,
    /** How far the slope runs for each metre down. */
    slope: 1.5,
    /** The furthest a slope runs before a wall ends it. */
    furthest: 12,
};

export const ABUTMENT = { length: 1.2 };

/** How far what stands on uneven ground goes on into it. */
export const INTO_GROUND = 0.5;

export const PIER = {
    /** About how far apart piers stand. */
    span: 25,
    /** How far a pier moves along the bridge to keep off a track below. */
    shift: 10,
    /** The least between two supports. */
    apart: 5,
    /** The column: along the bridge, and across it as a share of the girder. */
    along: 1.4,
    across: { share: 0.45, least: 1.4, most: 3.2 },
    /** Each metre of height makes a column this much thicker, up to `most`. */
    stouter: { each: 0.03, most: 1.2 },
    chamfer: 0.25,
    /** The head widens over at most this height. */
    head: 1.8,
    /** The widest girder underside one column carries. */
    carries: 7.6,
    /** The crossbeam's depth, over several columns or in a portal. */
    beam: 1.2,
    /** From a track's centreline to a column, and the least in a tight spot. */
    clear: 2.2,
    tight: 1.7,
    /** How far to a side of the bridge a portal's columns may stand. */
    portal: 16,
};

/** A cutting, and a tunnel, which has the same floor and walls. */
export const TRENCH = {
    /** From the track's centreline to the wall. */
    half: 2.5,
    /** A neighbour's this much further away is joined all the same. */
    fill: 0.5,
    /** The wall's thickness, and how high its kerb stands out of the ground. */
    wall: 0.4,
    kerb: 0.3,
    /** How far it goes on past the end of a track. */
    pastEnd: 1,
    /** Ground that falls more than this for each metre across is a cliff. */
    cliff: 2,
};

export const TUNNEL = {
    /** From the ballast top to the roof, without and with a contact wire. */
    clear: 4.6,
    wired: 6.1,
    /** The roof's thickness. */
    roof: 0.4,
    /** The lowest a roof comes under other track, and how fast it rises beside. */
    lowest: 3,
    rises: 1 / 4,
    /**
     * Track that crosses this near over a cutting needs a roof under it; on an
     * embankment, as near as its slopes come.
     */
    under: 3,
    /** The most a headwall stands up over the roof. */
    headwall: 3,
    /** How light its inside is, to a cutting's 1, and the walls' cut tops. */
    dark: 0.6,
    cut: 1.25,
};

/** A pixel that covers more than this (m) gets the plain version. */
export const PLAIN_PIXEL = 0.15;
