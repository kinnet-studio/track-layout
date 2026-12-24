import {
    DataTexture,
    LinearFilter,
    LinearMipmapLinearFilter,
    RGBAFormat,
    RepeatWrapping,
    UnsignedByteType,
} from 'three';

/** The texture's size, in texels a side. It repeats without a seam. */
export const GRAIN_SIZE = 128;

/** A whole number for a point of a grid, much like a random one. */
function scramble(x: number, y: number, seed: number): number {
    let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + seed;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h = Math.imul(h ^ (h >>> 16), 2246822519);
    return (h ^ (h >>> 13)) >>> 0;
}

/**
 * Smooth noise in 0…1 with `across` by `down` cells over the texture, as one
 * number for each texel.
 */
function cells(across: number, down: number, seed: number): Float32Array {
    const values = new Float32Array(GRAIN_SIZE * GRAIN_SIZE);
    const ease = (t: number) => t * t * (3 - 2 * t);
    const corners = new Float32Array(across * down);
    for (let n = 0; n < corners.length; n++) {
        const j = Math.floor(n / across);
        corners[n] = scramble(n - j * across, j, seed) / 2 ** 32;
    }
    for (let y = 0; y < GRAIN_SIZE; y++) {
        const v = (y * down) / GRAIN_SIZE;
        const j = Math.floor(v);
        const b = ease(v - j);
        const above = j * across;
        const below = ((j + 1) % down) * across;
        for (let x = 0; x < GRAIN_SIZE; x++) {
            const u = (x * across) / GRAIN_SIZE;
            const i = Math.floor(u);
            const a = ease(u - i);
            const next = (i + 1) % across;
            const top =
                corners[above + i]! * (1 - a) + corners[above + next]! * a;
            const low =
                corners[below + i]! * (1 - a) + corners[below + next]! * a;
            values[y * GRAIN_SIZE + x] = top * (1 - b) + low * b;
        }
    }
    return values;
}

/** Layers of noise added up, spread to fill 0…1 with a mean of a half. */
function layered(layers: [across: number, down: number, much: number][]) {
    const sum = new Float32Array(GRAIN_SIZE * GRAIN_SIZE);
    layers.forEach(([across, down, much], k) => {
        const layer = cells(across, down, 7919 * (k + 1) + 31 * across + down);
        for (let n = 0; n < sum.length; n++) sum[n]! += much * layer[n]!;
    });
    const mean = sum.reduce((all, v) => all + v, 0) / sum.length;
    const spread = Math.sqrt(
        sum.reduce((all, v) => all + (v - mean) ** 2, 0) / sum.length
    );
    // Two and a half times the spread to either side is nearly all of it.
    return sum.map(v => 0.5 + (v - mean) / (5 * spread));
}

/**
 * The noise that concrete and earth are drawn with, the same every time: broad
 * patches in red, a fine grain in green, and streaks down in blue. As a texture
 * it blurs by itself with distance, rather than shimmer.
 */
export function grainTexture(): DataTexture {
    const channels = [
        layered([
            [4, 4, 1],
            [8, 8, 0.7],
            [16, 16, 0.5],
            [32, 32, 0.3],
        ]),
        layered([
            [16, 16, 0.4],
            [32, 32, 0.7],
            [64, 64, 1],
        ]),
        layered([
            [16, 2, 0.8],
            [32, 3, 1],
            [64, 6, 0.6],
        ]),
    ];
    const data = new Uint8Array(4 * GRAIN_SIZE * GRAIN_SIZE).fill(255);
    channels.forEach((values, channel) => {
        values.forEach((v, n) => {
            data[4 * n + channel] = Math.round(
                255 * Math.min(1, Math.max(0, v))
            );
        });
    });
    const texture = new DataTexture(
        data,
        GRAIN_SIZE,
        GRAIN_SIZE,
        RGBAFormat,
        UnsignedByteType
    );
    texture.name = 'grain';
    texture.wrapS = texture.wrapT = RepeatWrapping;
    texture.magFilter = LinearFilter;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = 4;
    texture.needsUpdate = true;
    return texture;
}
