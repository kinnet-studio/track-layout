import { BCurve } from '@ue-too/curve';

export type XY = [number, number];

export const records = new URL('../../core/tests/records/', import.meta.url);

/** Mulberry32, so every run records the same cases. */
export const seeded = (seed: number) => (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export const bcurve = (points: XY[]) =>
    new BCurve(points.map(([x, y]) => ({ x, y })));
export const xy = ({ x, y }: { x: number; y: number }): XY => [x, y];
export const point = ([x, y]: XY) => ({ x, y });
export const apart = (a: XY, b: XY) => Math.hypot(a[0] - b[0], a[1] - b[1]);
/** As a save file holds it: without the fields that are undefined. */
export const asJson = <T>(value: T): T => JSON.parse(JSON.stringify(value));
