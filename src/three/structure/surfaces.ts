import {
    Color,
    DataTexture,
    type IUniform,
    SRGBColorSpace,
    type Texture,
} from 'three';

import type { Extension } from '../materials.js';
import { grainTexture } from './grain.js';

/*
 * How concrete and earth look, drawn in the fragment shader over the material's
 * colour. Every vertex of a structure tells where on its face it is, `aSurface`:
 *
 *  x  metres along the bridge, or around a column
 *  y  metres down from the edge that rain runs off; across, on a level face
 *  z  metres up from the foot, or `ALOFT` for what doesn't stand on the ground
 *  w  metres up to the rails that it stands before, or `NO_RAILS`; how light it
 *     is, on a cutting or tunnel
 */

/** `aSurface.z` well off the ground (m). */
export const ALOFT = 99;
/** `aSurface.w` of what hides no rails. */
export const NO_RAILS = 99;

/**
 * Photographs to draw structures with. They repeat, so each has to tile, with
 * `RepeatWrapping`. Only how they vary is used: the colours stay the
 * materials' own. Whoever loads them disposes of them.
 */
export type StructureScans = {
    /**
     * Concrete cast against panels, `CONCRETE_SCAN.size` metres a side, with
     * the lines between the panels where `CONCRETE_SCAN` says.
     */
    concrete: Texture;
    /** The relief of `concrete`: a normal map with green upwards. */
    concreteNormal: Texture;
    /** Grass seen from above, `GRASS_SIZE` metres a side. */
    grass: Texture;
};

/** The concrete's photograph: Poly Haven's "Concrete Wall 008". */
const CONCRETE_SCAN = {
    size: 2.71,
    /** Panels in the photograph, across and down. */
    panels: [4, 2],
    /** Where its first lines are, as texture coordinates. */
    lines: [0.0166, 0.712],
} as const;
/** The grass's: Poly Haven's "Grass Ground". */
const GRASS_SIZE = 2.51;

/** One pixel, for where there is no photograph. */
function flat(r: number, g: number, b: number): DataTexture {
    const texture = new DataTexture(new Uint8Array([r, g, b, 255]), 1, 1);
    texture.needsUpdate = true;
    return texture;
}

/** The textures the looks below share, which can change while they are drawn. */
export class StructureTextures {
    readonly uniforms: Record<
        'uConcrete' | 'uConcreteNormal' | 'uGrass',
        IUniform<Texture>
    >;
    private readonly _plain = flat(255, 255, 255);
    private readonly _level = flat(128, 128, 255);
    private _grain: DataTexture | null = null;

    constructor() {
        this._plain.colorSpace = SRGBColorSpace;
        this.uniforms = {
            uConcrete: { value: this._plain },
            uConcreteNormal: { value: this._level },
            uGrass: { value: this._plain },
        };
    }

    /** The noise, made when it is first asked for. */
    get grain(): DataTexture {
        return (this._grain ??= grainTexture());
    }

    use(scans: StructureScans | null): void {
        this.uniforms.uConcrete.value = scans?.concrete ?? this._plain;
        this.uniforms.uConcreteNormal.value =
            scans?.concreteNormal ?? this._level;
        this.uniforms.uGrass.value = scans?.grass ?? this._plain;
    }

    dispose(): void {
        this.use(null);
        this._plain.dispose();
        this._level.dispose();
        this._grain?.dispose();
        this._grain = null;
    }
}

const f = (n: number): string =>
    Number.isInteger(n) ? n.toFixed(1) : String(n);
const vec2 = (x: number, y: number): string => `vec2(${f(x)}, ${f(y)})`;

const VERTEX_PARS = /* glsl */ `
attribute vec4 aSurface;
uniform sampler2D uConcrete;
uniform sampler2D uGrass;
varying vec3 vSurface;
varying vec2 vGround;
varying float vFacing;
varying vec3 vConcreteMean;
varying vec3 vGrassMean;

// A photograph's smallest copy is its mean colour.
vec3 meanOf(sampler2D photo) {
    return max(textureLod(photo, vec2(0.5), 16.0).rgb, 0.02);
}`;
const VERTEX_MAIN = /* glsl */ `
    vSurface = aSurface.xyz;
    vGround = transformed.xy;
    vFacing = normal.z;
    vConcreteMean = meanOf(uConcrete);
    vGrassMean = meanOf(uGrass);`;

const { size, panels, lines } = CONCRETE_SCAN;
/** The photographs' colour and relief are gone at so much of them a pixel. */
const COLOUR_GONE = 0.12;
const RELIEF_GONE = 0.02;
const FRAGMENT_PARS = /* glsl */ `
uniform sampler2D uGrain;
uniform sampler2D uConcrete;
uniform sampler2D uConcreteNormal;
varying vec3 vSurface;
varying vec2 vGround;
varying float vFacing;
varying vec3 vConcreteMean;
varying vec3 vGrassMean;

// How much of the pixel around x lies on lines \`width\` wide, \`pitch\` apart.
// Lines thinner than a pixel fade rather than shimmer.
float lines(float x, float pitch, float width) {
    float pixel = max(fwidth(x), 1e-5);
    float off = abs(fract(x / pitch + 0.5) - 0.5) * pitch;
    return clamp((0.5 * (width + pixel) - off) / pixel, 0.0, 1.0) *
        min(1.0, width / pixel);
}

// Where on the photograph of concrete a face is, before \`scanned\` moves it.
vec2 onScan() {
    return ${vec2(...lines)} + vec2(vSurface.x, -vSurface.y) / ${f(size)};
}

// Each stretch of wall as big as the photograph takes other panels of it, so
// it doesn't show that they repeat. The lines between panels hide the change.
vec2 moved(vec2 at) {
    vec2 cell = floor((at - ${vec2(...lines)}) * ${vec2(1, panels[1])});
    float random = fract(sin(dot(mod(cell, 61.0), vec2(12.9898, 78.233))) * 43758.5453);
    vec2 by = floor(vec2(random, fract(random * 57.0)) * ${vec2(panels[0], panels[1])});
    return at + by / ${vec2(panels[0], panels[1])};
}

// How much of a photograph shows: 1 near by, and 0 where a pixel covers so much
// of it, across the shorter way, that only its mean is left. \`dx\` and \`dy\` are
// how far a pixel goes on it.
float shows(vec2 dx, vec2 dy, float most) {
    float pixel = sqrt(min(dot(dx, dx), dot(dy, dy)));
    return 1.0 - smoothstep(0.5 * most, most, pixel);
}

vec3 concrete(vec3 colour, float seams, out vec2 relief) {
    vec2 at = vSurface.xy;
    float upright = 1.0 - smoothstep(0.35, 0.7, abs(vFacing));
    float broad = texture2D(uGrain, at / 11.0).r - 0.5;
    float patches = texture2D(uGrain, at.yx / 2.9 + 0.37).r - 0.5;
    float fine = texture2D(uGrain, at / 1.1).g - 0.5;
    colour *= 1.0 + 0.3 * broad + 0.2 * patches + 0.12 * fine;

    // The tops are floated smooth; all else shows the panels it was cast in.
    float panelled = 1.0 - smoothstep(0.3, 0.7, vFacing);
    vec2 scan = onScan();
    vec2 dx = dFdx(scan);
    vec2 dy = dFdy(scan);
    scan = moved(scan);
    float seen = panelled * shows(dx, dy, ${f(COLOUR_GONE)});
    if (seen > 0.0) {
        vec3 detail = textureGrad(uConcrete, scan, dx, dy).rgb / vConcreteMean;
        colour *= mix(vec3(1.0), detail * detail, seen);
    }
    relief = vec2(0.0);
    float felt = panelled * shows(dx, dy, ${f(RELIEF_GONE)});
    if (felt > 0.0) {
        relief = felt * (2.0 * textureGrad(uConcreteNormal, scan, dx, dy).xy - 1.0);
    }

    // Joints between the pours.
    colour *= 1.0 - seams;

    // Rain washes dirt off the edges and down the sides in streaks, more of
    // them in some places than in others.
    float down = max(0.0, vSurface.y);
    float runs = texture2D(uGrain, vec2(vSurface.x / 5.3, down / 17.0)).b;
    float wet = clamp(0.5 + 2.2 * broad, 0.12, 1.0);
    float streak = clamp(2.4 * (runs - 0.4), 0.0, 1.0) * exp(-0.8 * down) * wet;
    float edge = 0.4 * exp(-8.0 * down);
    float dirt = upright * min(1.0, 0.8 * streak + edge * (0.7 + broad));
    // Level tops gather it.
    dirt += 0.3 * step(0.7, vFacing) * (0.55 + 1.6 * patches + broad);
    // Low down it is damp, and a little green.
    float damp = exp(-1.3 * vSurface.z) * (0.75 + 1.2 * patches);
    colour = mix(colour, colour * vec3(0.5, 0.47, 0.42), clamp(dirt, 0.0, 1.0));
    return mix(colour, colour * vec3(0.5, 0.55, 0.4), clamp(damp, 0.0, 1.0));
}

// The normal at a \`place\` with \`relief\` on it, where \`at\` runs over the face.
vec3 raised(vec3 normal, vec3 place, vec2 at, vec2 relief) {
    vec3 px = dFdx(place);
    vec3 py = dFdy(place);
    vec2 ax = dFdx(at);
    vec2 ay = dFdy(at);
    vec3 q = cross(py, normal);
    vec3 r = cross(normal, px);
    vec3 right = q * ax.x + r * ay.x;
    vec3 up = q * ax.y + r * ay.y;
    float longest = max(dot(right, right), dot(up, up));
    if (longest <= 0.0) return normal;
    return normalize(
        normal + (right * relief.x + up * relief.y) * inversesqrt(longest)
    );
}`;

/** How much deeper than real the relief is, to show by daylight. */
const RELIEF = 3;
const RAISE = /* glsl */ `
    vec3 bumpy = raised(normal, -vViewPosition, onScan(), ${f(RELIEF)} * relief);
    if (relief != vec2(0.0)) normal = bumpy;`;

/**
 * The girder is cast in lengths, and its sides show the joint between each two.
 * Underneath, tracks side by side would show theirs at different places.
 */
const GIRDER_MAIN = /* glsl */ `
    vec2 relief;
    float joints = abs(vFacing) > 0.98
        ? 0.0
        : 0.5 * lines(vSurface.x, ${f(size)}, 0.03);
    diffuseColor.rgb = concrete(diffuseColor.rgb, joints, relief);`;
/** Piers, and the walls at a bridge's ends, show the panels they were cast in. */
const PANELS = /* glsl */ `
float panelLines() {
    return 0.3 * max(
        lines(vSurface.x, ${f(size / panels[0])}, 0.012),
        lines(vSurface.y, ${f(size / panels[1])}, 0.012)
    );
}`;
const PIER_MAIN = /* glsl */ `
    vec2 relief;
    diffuseColor.rgb = concrete(diffuseColor.rgb, panelLines(), relief);`;

/**
 * Cuttings and tunnels are cast in lengths as girders are, and get no daylight
 * where they have a roof.
 */
const TUNNEL_MAIN = /* glsl */ `
    vec2 relief;
    float joints = abs(vFacing) > 0.7
        ? 0.0
        : 0.5 * lines(vSurface.x, ${f(size)}, 0.03);
    diffuseColor.rgb = concrete(diffuseColor.rgb, joints, relief) * vLight;`;

/** Grass on the slopes, gravel on the level, and concrete where it is cut off. */
const BANK_PARS = /* glsl */ `${PANELS}
uniform sampler2D uGrass;
uniform vec3 uGravel;
uniform vec3 uSoil;
uniform vec3 uWall;`;
const BANK_MAIN = /* glsl */ `
    vec2 relief = vec2(0.0);
    if (vFacing < 0.3) {
        diffuseColor.rgb = concrete(uWall, panelLines(), relief);
    } else {
        vec2 at = vGround;
        float broad = texture2D(uGrain, at / 13.0).r - 0.5;
        float patches = texture2D(uGrain, at.yx / 2.3 + 0.37).r - 0.5;
        float fine = texture2D(uGrain, at / 1.7).g - 0.5;
        float finer = texture2D(uGrain, at.yx / 0.6).g - 0.5;
        vec2 blades = at / ${f(GRASS_SIZE)};
        vec3 grass = diffuseColor.rgb * (1.0 + 0.5 * broad + 0.3 * fine + 0.2 * finer) *
            texture2D(uGrass, blades).rgb / vGrassMean;
        float bare = smoothstep(0.12, 0.42, patches + 0.6 * broad);
        grass = mix(grass, uSoil * (1.0 + 0.6 * fine), 0.35 * bare);
        vec3 gravel = uGravel * (1.0 + 0.7 * fine + 0.5 * finer);
        diffuseColor.rgb = mix(grass, gravel, smoothstep(0.9, 0.98, vFacing));
    }`;

const drawnWith = (
    { uniforms, grain }: StructureTextures,
    fragmentMain: string,
    colours: Record<string, number> = {},
    fragmentPars = ''
): Extension => ({
    uniforms: {
        ...uniforms,
        uGrain: { value: grain },
        ...Object.fromEntries(
            Object.entries(colours).map(([name, hex]) => [
                name,
                { value: new Color(hex) },
            ])
        ),
    },
    vertexPars: VERTEX_PARS,
    vertexMain: VERTEX_MAIN,
    fragmentPars: FRAGMENT_PARS + fragmentPars,
    fragmentMain,
    fragmentNormal: RAISE,
});

/** The look of a viaduct's deck and girder. */
export const girderLook = (textures: StructureTextures) =>
    drawnWith(textures, GIRDER_MAIN);
/** The look of the piers. */
export const pierLook = (textures: StructureTextures) =>
    drawnWith(textures, PIER_MAIN, {}, PANELS);
/** The look of an embankment, whose colour is its grass. */
export const bankLook = (textures: StructureTextures) =>
    drawnWith(
        textures,
        BANK_MAIN,
        { uGravel: 0x8a8375, uSoil: 0x8a7a5c, uWall: 0xb4b2ab },
        BANK_PARS
    );
/** The look of cuttings and tunnels. */
export function tunnelLook(textures: StructureTextures): Extension {
    const pars = '\nvarying float vLight;';
    const look = drawnWith(textures, TUNNEL_MAIN, {}, pars);
    return {
        ...look,
        vertexPars: look.vertexPars + pars,
        vertexMain: `${look.vertexMain}
    vLight = aSurface.w;`,
    };
}
