import type { PathPoint } from '../detail/segment-path.js';
import { DECK, EMBANKMENT, INTO_GROUND } from './dims.js';
import type { Deck, Hand, Site } from './site.js';

/** Side by side, the two decks run a little into each other (m). */
const LAP = 0.02;
/** This near to its end a track may be about to leave a side to itself (m). */
const AT_END = 0.2;

/**
 * How a deck or an embankment ends on one side of a track: open, with an edge
 * of its own; joined to the one beside it; or flush against something that is
 * as high but built another way.
 */
export type Edge = 'open' | 'joined' | 'flush';

/** One side of the deck at a point of a track. */
export type DeckSide = {
    edge: Edge;
    /** How far out it goes. */
    reach: number;
    /** The heights of the deck's top and the girder's underside there. */
    top: number;
    under: number;
    /** The track that a joined deck goes on under. */
    next?: { segment: number; s: number };
    /** Where that track ends, how far it turns away for each metre across. */
    skew?: number;
};

/** One side of an embankment at a point of a track. */
export type BankSide = {
    edge: Edge;
    /** How far out the level top goes, and its height there. */
    reach: number;
    top: number;
    /** The slope's foot, and the bottom of the wall that cuts it off. */
    foot: number;
    footZ: number;
    wallZ: number;
};

/** The side of the deck `own` that segment `n` has at `p`. */
export function deckSide(
    site: Site,
    n: number,
    p: PathPoint,
    hand: Hand,
    own: Deck
): DeckSide {
    const { top, under } = own;
    const limit = site.limit(n, p, hand, DECK.half + DECK.fill);
    if (limit === null) return { edge: 'open', reach: DECK.half, top, under };
    if (!limit.level) {
        const reach = Math.min(DECK.half, limit.at);
        return { edge: 'open', reach, top, under };
    }
    const path = site.path(limit.segment);
    const q = path.at(limit.s);
    const other = site.deck(limit.segment, q);
    if (other.kind !== 'viaduct') {
        const reach = Math.min(DECK.half, limit.at);
        return { edge: 'flush', reach, top, under };
    }
    const side: DeckSide = {
        edge: 'joined',
        reach: limit.at + LAP,
        top: (top + other.top) / 2,
        under: (under + other.under) / 2,
        next: { segment: limit.segment, s: limit.s },
    };
    if (Math.min(limit.s, path.length - limit.s) < AT_END) {
        const along = p.hx * q.hx + p.hy * q.hy || 1;
        side.skew = Math.abs((p.hx * q.hy - p.hy * q.hx) / along);
    }
    return side;
}

/** The side of the embankment that segment `n` has at `p`, with its top at `top`. */
export function bankSide(
    site: Site,
    n: number,
    p: PathPoint,
    hand: Hand,
    top: number
): BankSide {
    const nx = -p.hy * hand;
    const ny = p.hx * hand;
    const groundAt = (u: number) => site.groundAt(p.x + nx * u, p.y + ny * u);
    const into = site.ground === null ? 0 : INTO_GROUND;
    const { half, slope, fill, furthest } = EMBANKMENT;

    // Where the slope meets the ground, which may slope itself.
    let foot = half;
    for (let k = 0; k < 6; k++) {
        const down = Math.max(0, top - groundAt(foot));
        foot = Math.min(furthest, half + slope * down);
        if (site.ground === null) break;
    }
    foot += slope * into;
    const footZ = top - (foot - half) / slope;

    const limit = site.limit(n, p, hand, Math.max(foot, half + fill));
    if (limit === null) {
        const wallZ = Math.min(footZ, groundAt(foot) - into);
        return { edge: 'open', reach: half, top, foot, footZ, wallZ };
    }
    const { at } = limit;
    const wallTo = (z: number) => Math.min(z, groundAt(at) - into);
    if (limit.level && at <= half + fill) {
        const other = site.deck(
            limit.segment,
            site.path(limit.segment).at(limit.s)
        );
        if (other.kind === 'embankment') {
            const z = (top + other.top) / 2;
            const reach = at + LAP;
            return {
                edge: 'joined',
                reach,
                top: z,
                foot: reach,
                footZ: z,
                wallZ: z,
            };
        }
        return {
            edge: 'flush',
            reach: at,
            top,
            foot: at,
            footZ: top,
            wallZ: wallTo(top),
        };
    }
    const reach = Math.min(half, at);
    const cut = top - (at - reach) / slope;
    return {
        edge: 'open',
        reach,
        top,
        foot: at,
        footZ: cut,
        wallZ: wallTo(cut),
    };
}
