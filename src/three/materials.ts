import {
    type Camera,
    Color,
    type IUniform,
    MeshLambertMaterial,
    type OrthographicCamera,
    type PerspectiveCamera,
    type WebGLProgramParametersWithUniforms,
} from 'three';

import {
    TRACK_TEX_SIZE,
    ballastHalfWidthForGauge,
} from '../shared/track-dimensions.js';
import {
    NO_RAILS,
    type StructureScans,
    StructureTextures,
    bankLook,
    girderLook,
    pierLook,
    tunnelLook,
} from './structure/surfaces.js';

/** The narrowest the ballast, slab and bed may look on screen, in pixels. */
export const MIN_TRACK_WIDTH_PX = 2;

/**
 * The half-width (m) to draw a part at so it is at least `minWidthPx` wide on
 * screen. The vertex shader runs the same formula: `widenedHalfWidth` in
 * `WIDTH_GLSL` below. Change the two together.
 */
export function widenedHalfWidth(
    trueHalfWidth: number,
    metresPerPixel: number,
    minWidthPx = MIN_TRACK_WIDTH_PX
): number {
    return Math.max(trueHalfWidth, (minWidthPx * metresPerPixel) / 2);
}

/**
 * Metres per screen pixel at a depth in view space. An orthographic `zoom` is
 * the board zoom in px per metre, so depth doesn't matter; a perspective
 * camera spreads `2 * depth * tan(fov / 2)` metres over the viewport height.
 * The vertex shader runs the same formula: `metresPerPixelAt` in `WIDTH_GLSL`
 * below. Change the two together.
 */
export function metresPerPixelAt(
    viewDepth: number,
    camera: {
        isOrthographic: boolean;
        zoom: number;
        fovDeg: number;
        viewportHeightPx: number;
    }
): number {
    if (camera.isOrthographic) return 1 / camera.zoom;
    const fovTan = Math.tan((camera.fovDeg * Math.PI) / 360);
    return (2 * viewDepth * fovTan) / camera.viewportHeightPx;
}

/**
 * `widenedHalfWidth` and `metresPerPixelAt` in GLSL, with the uniforms they
 * read. They are the same formulas as the two functions above.
 */
const WIDTH_GLSL = /* glsl */ `
uniform float uMetresPerPixel;
uniform float uPerspective;
uniform float uFovTan;
uniform float uViewportHeight;
uniform float uMinWidthPx;

float widenedHalfWidth(float trueHalfWidth, float metresPerPixel, float minWidthPx) {
    return max(trueHalfWidth, (minWidthPx * metresPerPixel) / 2.0);
}

float metresPerPixelAt(float viewDepth) {
    return uPerspective > 0.5
        ? (2.0 * viewDepth * uFovTan) / uViewportHeight
        : uMetresPerPixel;
}
`;

/** The uniforms every widened material shares. */
export type TrackUniforms = {
    /** Metres per pixel for an orthographic camera. */
    uMetresPerPixel: IUniform<number>;
    /** 1 for a perspective camera, which measures per vertex; else 0. */
    uPerspective: IUniform<number>;
    /** A perspective camera's `tan(fov / 2)`, after its zoom. */
    uFovTan: IUniform<number>;
    /** The viewport height in the pixels `uMinWidthPx` counts. */
    uViewportHeight: IUniform<number>;
    uMinWidthPx: IUniform<number>;
    /**
     * How far from the camera (m) the detailed track takes over from the
     * simple one; 0 for nowhere.
     */
    uDetailRadius: IUniform<number>;
};

/**
 * Push each edge vertex (`aSide` ±1) out along `aAcross` until the part is at
 * least `uMinWidthPx` wide on screen, measuring metres per pixel at the
 * vertex's own depth in view space. Centreline vertices stay put.
 */
const WIDEN_VERTEX = {
    pars: /* glsl */ `
attribute vec2 aAcross;
attribute float aSide;
attribute float aHalfWidth;
${WIDTH_GLSL}`,
    main: /* glsl */ `
    float trackViewDepth = -(modelViewMatrix * vec4(transformed, 1.0)).z;
    float trackMetresPerPixel = metresPerPixelAt(trackViewDepth);
    transformed.xy += aAcross * aSide *
        (widenedHalfWidth(aHalfWidth, trackMetresPerPixel, uMinWidthPx) - aHalfWidth);`,
};

// ---------------------------------------------------------------------------
// Sleepers, drawn as stripes in a decal over the ballast or slab top, after the
// 2D textures in track-render-system.ts.

/** Sleeper pitch along the track (m): the 2D texture's `TRACK_TEXTURE_TILE_LEN`. */
const SLEEPER_PITCH = 0.6;
/** Ballasted: a concrete tie 12 texture px of the 64 px pitch long. */
const TIE_DUTY = 12 / TRACK_TEX_SIZE;
/** Slab: a tie block under each rail, 8 px of the pitch long and 14 px of the gauge wide. */
const BLOCK_DUTY = 8 / TRACK_TEX_SIZE;
const BLOCK_WIDTH_PER_GAUGE = 14 / TRACK_TEX_SIZE;
/**
 * `ballastHalfWidthForGauge(gauge)` is the tie half-width,
 * `gauge * TIE_HALF_WIDTH_PER_GAUGE`, plus a fixed shoulder. So the shader gets
 * the tie half-width and the gauge back from a surface's true half-width.
 */
const SHOULDER = ballastHalfWidthForGauge(0);
const TIE_HALF_WIDTH_PER_GAUGE = ballastHalfWidthForGauge(1) - SHOULDER;
/**
 * Sleepers show in full from 5 px per metre, where 2D shows rails and ties
 * (`ZOOM_THRESHOLD_DETAILED_TRACK`), and fade out by half that.
 */
const SLEEPER_FADE_START = 1 / 5;
const SLEEPER_FADE_END = 2 / 5;

/** A JS number as a GLSL float literal. */
const f = (n: number): string =>
    Number.isInteger(n) ? n.toFixed(1) : String(n);

/**
 * Pass the true (unwidened) position on the top to the fragment shader: metres
 * along the segment and across the centreline. Comes after `WIDEN_VERTEX`.
 */
const SLEEPER_VERTEX = {
    pars: /* glsl */ `
attribute float aAlong;
varying float vAlong;
varying float vAcross;
varying float vHalfWidth;
varying float vMetresPerPixel;`,
    main: /* glsl */ `
    vAlong = aAlong;
    vAcross = aSide * aHalfWidth;
    vHalfWidth = aHalfWidth;
    vMetresPerPixel = trackMetresPerPixel;`,
};

/**
 * The stripes are box-filtered over each pixel's footprint, so ties thinner
 * than a pixel fade into the surface under them instead of shimmering.
 */
const SLEEPER_FRAGMENT_PARS = /* glsl */ `
varying float vAlong;
varying float vAcross;
varying float vHalfWidth;
varying float vMetresPerPixel;

// How much of [0, x] lies on stripes \`duty\` wide, centred in each unit.
float stripeIntegral(float x, float duty) {
    return floor(x) * duty + clamp(fract(x) - 0.5 + 0.5 * duty, 0.0, duty);
}

// How much of a footprint \`w\` wide, centred on x, lies on the stripes.
float stripeCoverage(float x, float w, float duty) {
    w = max(w, 1e-5);
    return (stripeIntegral(x + 0.5 * w, duty) - stripeIntegral(x - 0.5 * w, duty)) / w;
}

// How much of a footprint \`w\` wide lies inside an edge \`inside\` metres away.
float edgeCoverage(float inside, float w) {
    return clamp(inside / max(w, 1e-5) + 0.5, 0.0, 1.0);
}
`;

type SurfaceStyle = 'ballast' | 'slab';

/** Across the track: how much of the pixel is on a tie (ballasted) or a block (slab). */
const SLEEPER_ACROSS: Record<SurfaceStyle, string> = {
    ballast: /* glsl */ `
        float tieHalfWidth = vHalfWidth - ${f(SHOULDER)};
        float across = edgeCoverage(tieHalfWidth - abs(vAcross), fwidth(vAcross));`,
    slab: /* glsl */ `
        float gauge = (vHalfWidth - ${f(SHOULDER)}) / ${f(TIE_HALF_WIDTH_PER_GAUGE)};
        float blockHalfWidth = ${f(BLOCK_WIDTH_PER_GAUGE / 2)} * gauge;
        float across = edgeCoverage(
            blockHalfWidth - abs(abs(vAcross) - 0.5 * gauge),
            fwidth(vAcross)
        );`,
};

/** The decal's alpha: how much of the pixel is sleeper, after the fade. */
function sleeperFragmentMain(style: SurfaceStyle): string {
    const duty = style === 'ballast' ? TIE_DUTY : BLOCK_DUTY;
    return /* glsl */ `
    {
        float pitches = vAlong / ${f(SLEEPER_PITCH)};
        float along = stripeCoverage(pitches, fwidth(pitches), ${f(duty)});
        ${SLEEPER_ACROSS[style]}
        float shown = 1.0 - smoothstep(
            ${f(SLEEPER_FADE_START)}, ${f(SLEEPER_FADE_END)}, vMetresPerPixel
        );
        float sleeper = along * across * shown;
        diffuseColor.a *= sleeper;
    }`;
}

// ---------------------------------------------------------------------------
// Rails

const RUNNING_COLOR = 0xd0d0d0;

/** Colour each rail's top face (`aRunning` 1) as the running strip. */
const RUNNING_STRIP = {
    vertexPars: /* glsl */ `
attribute float aRunning;
varying float vRunning;`,
    vertexMain: /* glsl */ `
    vRunning = aRunning;`,
    fragmentPars: /* glsl */ `
uniform vec3 uRunningColor;
varying float vRunning;`,
    fragmentMain: /* glsl */ `
    diffuseColor.rgb = mix(diffuseColor.rgb, uRunningColor, step(0.5, vRunning));`,
};

// ---------------------------------------------------------------------------
// Near and far

/** How much of the detail's radius is all detail: the simple track mixes in beyond. */
export const ALL_DETAIL = 0.8;

/**
 * Hand over from the simple rails and sleepers to the detailed ones around the
 * camera. Both sides run this test with the same noise per pixel, so over the
 * last fifth of the radius they mix without a gap or an overlap.
 */
const DETAIL_PARS = /* glsl */ `
uniform float uDetailRadius;

bool inDetail(float metresAway) {
    if (uDetailRadius <= 0.0) return false;
    float noise = fract(52.9829189 *
        fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    float allDetail = ${ALL_DETAIL.toFixed(2)} * uDetailRadius;
    return noise >= smoothstep(allDetail, uDetailRadius, metresAway);
}
`;
const HIDE_NEAR = /* glsl */ `
    if (inDetail(length(vViewPosition))) discard;`;
const HIDE_FAR = /* glsl */ `
    if (!inDetail(length(vViewPosition))) discard;`;

/**
 * The surfaces' polygon offsets pull them toward the camera by up to three
 * pixels of a flat face's depth slope, so the detail standing on them has to
 * come forward too. An offset of its own would pull each face by its own
 * slope, and a sleeper's side seen edge-on would come through the rails. So
 * every vertex moves by what a flat face there would, a little over the
 * surfaces' three pixels, and the detail keeps its own order.
 */
const DETAIL_PULL = {
    pars: `${WIDTH_GLSL}
// Moves what is at \`at\` in view space as an offset of \`pixels\` moves a flat
// face \`above\` it.
void pullForward(vec4 at, float above, float pixels) {
    float depth = -at.z;
    if (depth <= 0.0) return;
    vec3 up = (viewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz;
    float steep = max(0.01, abs(dot(normalize(at.xyz + above * up), up)));
    float pull = min(pixels * metresPerPixelAt(depth) / steep, 0.5 * depth);
    gl_Position.z = gl_Position.w *
        (projectionMatrix[3][2] - projectionMatrix[2][2] * (depth - pull)) /
        (depth - pull);
}
`,
    projected: /* glsl */ `
    pullForward(mvPosition, 0.0, 3.5);`,
};

// ---------------------------------------------------------------------------
// Ballast

/** The ballast's stones are about this far apart (m). */
const STONE_PITCH = 0.055;
/** The stones fade out as a pixel grows from the first size to the second (m). */
const STONE_FADE_START = 0.02;
const STONE_FADE_END = 0.07;
/** What the stones' shading averages to, found by sampling it. */
const STONE_MEAN = 0.86;

/**
 * Shades the ballast as loose stones: each point belongs to the nearest of a
 * scatter of centres, a stone has its own shade, and the gaps are dark. It is
 * scaled to average 1, so the ballast keeps its colour where they fade out.
 */
const STONES = {
    vertexPars: /* glsl */ `
varying vec2 vGround;`,
    vertexMain: /* glsl */ `
    vGround = transformed.xy;`,
    fragmentPars: /* glsl */ `
uniform float uPerspective;
varying vec2 vGround;

// Two numbers in [0, 1) for a grid cell (PCG2D).
vec2 stoneHash(ivec2 cell) {
    uvec2 v = uvec2(cell) * 1664525u + 1013904223u;
    v.x += v.y * 1664525u;
    v.y += v.x * 1664525u;
    v ^= v >> 16u;
    v.x += v.y * 1664525u;
    v.y += v.x * 1664525u;
    v ^= v >> 16u;
    return vec2(v >> 8u) / 16777216.0;
}

float ballastStones(vec2 ground) {
    float pixel = max(length(dFdx(ground)), length(dFdy(ground)));
    float shown = 1.0 - smoothstep(${f(STONE_FADE_START)}, ${f(STONE_FADE_END)}, pixel);
    if (shown <= 0.0) return 1.0;
    vec2 at = ground / ${f(STONE_PITCH)} - 0.5;
    ivec2 corner = ivec2(floor(at));
    vec2 within = fract(at);
    float nearest = 8.0;
    float second = 8.0;
    vec2 centre = vec2(0.0);
    vec2 stone = vec2(0.0);
    for (int i = 0; i < 4; i++) {
        ivec2 step = ivec2(i & 1, i >> 1);
        vec2 random = stoneHash(corner + step);
        vec2 away = vec2(step) + 0.8 * (random - 0.5) - within;
        float d = dot(away, away);
        if (d < nearest) {
            second = nearest;
            nearest = d;
            centre = away;
            stone = random;
        } else {
            second = min(second, d);
        }
    }
    // Each stone has its own shade and lies tilted its own way, so one side
    // of it is lighter; between stones it is dark.
    float shade = 0.72 + 0.5 * fract(stone.x * 7.0 + stone.y * 13.0);
    float turn = 6.2832 * fract(stone.x * 17.0 + stone.y * 5.0);
    float tilt = 0.7 * dot(centre, vec2(cos(turn), sin(turn)));
    float inside = smoothstep(0.0, 0.45, sqrt(second) - sqrt(nearest));
    float light = (0.55 + 0.6 * inside) * (shade + tilt) / ${f(STONE_MEAN)};
    return mix(1.0, light, shown);
}
`,
    fragmentMain: /* glsl */ `
    if (uPerspective > 0.5) diffuseColor.rgb *= ballastStones(vGround);`,
};

// ---------------------------------------------------------------------------
// Shader patches

type Shader = WebGLProgramParametersWithUniforms;

/** Code added to three's Lambert shader, each part after a stable chunk. */
export type Extension = {
    uniforms: Record<string, IUniform>;
    /** After `#include <common>` in the vertex shader. */
    vertexPars: string;
    /** After `#include <begin_vertex>`, which declares `transformed`. */
    vertexMain: string;
    /** After `#include <project_vertex>`, which sets `gl_Position`. */
    vertexProjected?: string;
    /** After `#include <common>` in the fragment shader. */
    fragmentPars?: string;
    /** After `#include <color_fragment>`, before lighting reads `diffuseColor`. */
    fragmentMain?: string;
    /** After `#include <normal_fragment_maps>`, before lighting reads `normal`. */
    fragmentNormal?: string;
};

/** Put `code` after three's `#include <chunk>`; throw if three has none. */
function after(source: string, chunk: string, code: string): string {
    const include = `#include <${chunk}>`;
    if (!source.includes(include)) {
        throw new Error(
            `track-layout/three: three's shader has no ${include} to extend`
        );
    }
    return source.replace(include, () => `${include}\n${code}`);
}

function extend(shader: Shader, extension: Extension): void {
    Object.assign(shader.uniforms, extension.uniforms);
    shader.vertexShader = after(
        after(shader.vertexShader, 'common', extension.vertexPars),
        'begin_vertex',
        extension.vertexMain
    );
    if (extension.vertexProjected !== undefined) {
        shader.vertexShader = after(
            shader.vertexShader,
            'project_vertex',
            extension.vertexProjected
        );
    }
    if (extension.fragmentPars !== undefined) {
        shader.fragmentShader = after(
            shader.fragmentShader,
            'common',
            extension.fragmentPars
        );
    }
    if (extension.fragmentMain !== undefined) {
        shader.fragmentShader = after(
            shader.fragmentShader,
            'color_fragment',
            extension.fragmentMain
        );
    }
    if (extension.fragmentNormal !== undefined) {
        shader.fragmentShader = after(
            shader.fragmentShader,
            'normal_fragment_maps',
            extension.fragmentNormal
        );
    }
}

function widened(uniforms: TrackUniforms): Extension {
    return {
        uniforms,
        vertexPars: WIDEN_VERTEX.pars,
        vertexMain: WIDEN_VERTEX.main,
    };
}

/** The ballast's widening, plus its stones. */
function widenedStones(uniforms: TrackUniforms): Extension {
    return {
        uniforms,
        vertexPars: WIDEN_VERTEX.pars + STONES.vertexPars,
        vertexMain: WIDEN_VERTEX.main + STONES.vertexMain,
        fragmentPars: STONES.fragmentPars,
        fragmentMain: STONES.fragmentMain,
    };
}

/** The surface's widening, plus the sleeper stripes as alpha. */
function widenedSleepers(
    uniforms: TrackUniforms,
    style: SurfaceStyle
): Extension {
    return {
        uniforms,
        vertexPars: WIDEN_VERTEX.pars + SLEEPER_VERTEX.pars,
        vertexMain: WIDEN_VERTEX.main + SLEEPER_VERTEX.main,
        fragmentPars: SLEEPER_FRAGMENT_PARS + DETAIL_PARS,
        // The stripes take derivatives, which `discard` must not come before.
        fragmentMain: sleeperFragmentMain(style) + HIDE_NEAR,
    };
}

/** The simple rails: a running strip, and nothing near the camera. */
function farRails(uniforms: TrackUniforms, runningColor: number): Extension {
    return {
        uniforms: {
            uDetailRadius: uniforms.uDetailRadius,
            uRunningColor: { value: new Color(runningColor) },
        },
        vertexPars: RUNNING_STRIP.vertexPars,
        vertexMain: RUNNING_STRIP.vertexMain,
        fragmentPars: RUNNING_STRIP.fragmentPars + DETAIL_PARS,
        fragmentMain: HIDE_NEAR + RUNNING_STRIP.fragmentMain,
    };
}

/**
 * A viaduct, with the look `look`. Its parapets come forward more than the track
 * behind them, which would show through otherwise.
 */
function hidingRails(uniforms: TrackUniforms, look: Extension): Extension {
    return {
        ...look,
        uniforms: { ...uniforms, ...look.uniforms },
        vertexPars: DETAIL_PULL.pars + look.vertexPars,
        vertexProjected: /* glsl */ `
    if (aSurface.w < ${f(NO_RAILS / 2)}) pullForward(mvPosition, aSurface.w, 5.0);`,
    };
}

/** A detailed part: nothing far from the camera, and clear of the surfaces. */
function near(uniforms: TrackUniforms): Extension {
    return {
        uniforms,
        vertexPars: DETAIL_PULL.pars,
        vertexMain: '',
        vertexProjected: DETAIL_PULL.projected,
        fragmentPars: DETAIL_PARS,
        fragmentMain: HIDE_FAR,
    };
}

/** The detailed rails: the same, with a running strip. */
function nearRails(uniforms: TrackUniforms, runningColor: number): Extension {
    return {
        uniforms: {
            ...uniforms,
            uRunningColor: { value: new Color(runningColor) },
        },
        vertexPars: DETAIL_PULL.pars + RUNNING_STRIP.vertexPars,
        vertexMain: RUNNING_STRIP.vertexMain,
        vertexProjected: DETAIL_PULL.projected,
        fragmentPars: RUNNING_STRIP.fragmentPars + DETAIL_PARS,
        fragmentMain: HIDE_FAR + RUNNING_STRIP.fragmentMain,
    };
}

/**
 * Polygon offsets that order the parts where they meet at one depth: the bed
 * under the surfaces, slab over ballast, the sleepers over both, and the rails
 * over everything. Each is the material's units, and its factor too while the
 * camera is a perspective one (`TrackMaterials.update` sets the factor).
 */
const POLYGON_OFFSET = {
    bed: -1,
    ballast: -2,
    slab: -3,
    sleepers: -4,
    rails: -5,
};

/**
 * A Lambert material, with `extension` added to its shader. three caches
 * compiled programs by `customProgramCacheKey()`, so materials whose shaders
 * are identical share a `programKey` and three compiles one program for them.
 * `programKey` defaults to `name`. An extension given as a function is made only
 * once the material is first drawn.
 */
function lambert(
    name: string,
    color: number,
    polygonOffset: number | null,
    extension?: Extension | (() => Extension),
    programKey = name
): MeshLambertMaterial {
    const material = new MeshLambertMaterial({ color });
    if (polygonOffset !== null) {
        material.polygonOffset = true;
        material.polygonOffsetFactor = polygonOffset;
        material.polygonOffsetUnits = polygonOffset;
    }
    if (extension !== undefined) {
        material.onBeforeCompile = shader =>
            extend(
                shader,
                typeof extension === 'function' ? extension() : extension
            );
        material.customProgramCacheKey = () => `track-layout:${programKey}`;
    }
    return material;
}

/**
 * A sleeper decal in `color`, drawn over its surface's geometry: it blends by
 * stripe coverage and writes no depth, so overlapping decals all show.
 */
function sleeperDecal(
    uniforms: TrackUniforms,
    style: SurfaceStyle,
    color: number
): MeshLambertMaterial {
    const material = lambert(
        `${style}Sleepers`,
        color,
        POLYGON_OFFSET.sleepers,
        widenedSleepers(uniforms, style)
    );
    material.transparent = true;
    material.depthWrite = false;
    return material;
}

const isPerspective = (camera: Camera): camera is PerspectiveCamera =>
    (camera as PerspectiveCamera).isPerspectiveCamera === true;
const isOrthographic = (camera: Camera): camera is OrthographicCamera =>
    (camera as OrthographicCamera).isOrthographicCamera === true;

/**
 * One material per part of the laid track, shared by every segment. Call
 * `update` with the camera before each render.
 *
 * A segment's surface is drawn twice over the same geometry: once with
 * `ballast` or `slab`, a plain colour, and once with the matching
 * `ballastSleepers` or `slabSleepers` decal, which blends the sleepers on top
 * and writes no depth. The ballast, slab, bed and both decals stay at least
 * `MIN_TRACK_WIDTH_PX` wide on screen, and a decal widens exactly as its
 * surface does.
 *
 * Same-height surfaces of a style share one plain colour, so overlaps at a
 * junction or diamond can't flicker; where two segments' sleepers overlap,
 * both show. The polygon offsets order the parts at one depth: bed −1,
 * ballast −2, slab −3, sleepers −4, rails −5. They are always the units; a
 * perspective camera also uses them as the factor, and an orthographic camera
 * sets the factor to 0 (see `update`).
 *
 * Within `uDetailRadius` of a perspective camera, `detailRails` and
 * `detailSleepers` show in place of `rails` and the sleeper decals: each pixel
 * shows one or the other. The surfaces are the same near and far. An
 * orthographic camera has no detail; its rails are under a pixel wide.
 */
export class TrackMaterials {
    readonly uniforms: TrackUniforms = {
        uMetresPerPixel: { value: 0 },
        uPerspective: { value: 0 },
        uFovTan: { value: 0 },
        uViewportHeight: { value: 1 },
        uMinWidthPx: { value: MIN_TRACK_WIDTH_PX },
        uDetailRadius: { value: 0 },
    };
    /** The ballasted surface: a plain colour, with stones in perspective. */
    readonly ballast = lambert(
        'ballast',
        0x706860,
        POLYGON_OFFSET.ballast,
        widenedStones(this.uniforms)
    );
    /** Concrete ties, drawn over a `ballast` mesh's geometry. */
    readonly ballastSleepers = sleeperDecal(this.uniforms, 'ballast', 0xa8a8a0);
    /** The slab surface. */
    readonly slab = lambert(
        'slab',
        0xc0bab0,
        POLYGON_OFFSET.slab,
        widened(this.uniforms),
        'widened'
    );
    /** A tie block under each rail, drawn over a `slab` mesh's geometry. */
    readonly slabSleepers = sleeperDecal(this.uniforms, 'slab', 0xa09a90);
    readonly bed = lambert(
        'bed',
        0x5a5248,
        POLYGON_OFFSET.bed,
        widened(this.uniforms),
        'widened'
    );
    /** Rust rails with a silver running strip on top. */
    readonly rails = lambert(
        'rails',
        0x6b3a1f,
        POLYGON_OFFSET.rails,
        farRails(this.uniforms, RUNNING_COLOR)
    );
    /** The masts and the contact wire. */
    readonly catenary = lambert('catenary', 0x606060, null);
    /** Sleepers and slab blocks with a height, in place of the decals. */
    readonly detailSleepers = lambert(
        'detailSleepers',
        0xa8a8a0,
        null,
        near(this.uniforms)
    );
    /** Rails with a head, web and foot, in place of `rails`. */
    readonly detailRails = lambert(
        'detailRails',
        0x6b3a1f,
        null,
        nearRails(this.uniforms, RUNNING_COLOR)
    );

    /** The textures that the materials of the structures share. */
    private readonly structures = new StructureTextures();
    /** The concrete of viaducts, and that of their piers. */
    readonly girders = lambert('girders', 0xbab7ae, null, () =>
        hidingRails(this.uniforms, girderLook(this.structures))
    );
    readonly piers = lambert('piers', 0xaeaba2, null, () =>
        pierLook(this.structures)
    );
    /** Embankments: the grass on them. */
    readonly banks = lambert('banks', 0x7f9163, null, () =>
        bankLook(this.structures)
    );
    /** Cuttings and tunnels, of the viaducts' concrete. */
    readonly tunnels = lambert('tunnels', 0xbab7ae, null, () =>
        tunnelLook(this.structures)
    );

    /** Whether the polygon offsets have their factor; unset until `update`. */
    private offsetFactorOn: boolean | undefined;

    /**
     * Feed the camera into the shared uniforms. `viewportHeightPx` is the
     * viewport height in the pixels the minimum width counts: CSS pixels, as
     * the board's `viewPortHeight` is.
     *
     * Zoomed out far enough that the sleepers have faded, an orthographic
     * camera hides the decals to skip their draws. A perspective camera
     * fades them per vertex, so they stay visible.
     *
     * The camera type also sets the polygon offsets' factor, which pulls a
     * face forward by its depth slope. Looking straight down, the flat tops
     * have none, so the factor would only pull the sloped shoulders forward,
     * over a crossing track's top and sleepers; an orthographic camera sets it
     * to 0, and the units alone order the parts. In perspective the tops slope
     * in depth too, and without the factor ballast shows through slab, so a
     * perspective camera sets it equal to the units.
     */
    update(camera: Camera, viewportHeightPx: number): void {
        if (!(viewportHeightPx > 0)) return;
        const u = this.uniforms;
        u.uViewportHeight.value = viewportHeightPx;
        let sleepersShown = true;
        if (isPerspective(camera)) {
            u.uPerspective.value = 1;
            u.uFovTan.value =
                Math.tan((camera.fov * Math.PI) / 360) / camera.zoom;
            this.setOffsetFactor(true);
        } else if (isOrthographic(camera)) {
            u.uPerspective.value = 0;
            u.uMetresPerPixel.value =
                (camera.top - camera.bottom) / camera.zoom / viewportHeightPx;
            u.uDetailRadius.value = 0;
            sleepersShown = u.uMetresPerPixel.value < SLEEPER_FADE_END;
            this.setOffsetFactor(false);
        }
        this.ballastSleepers.visible = sleepersShown;
        this.slabSleepers.visible = sleepersShown;
    }

    /** Show or hide the rails and catenary. */
    setDetailVisible(visible: boolean): void {
        this.rails.visible = visible;
        this.detailRails.visible = visible;
        this.catenary.visible = visible;
    }

    dispose(): void {
        for (const material of this.all()) material.dispose();
        this.structures.dispose();
    }

    /** Draw the structures with `scans`, or without any. */
    setScans(scans: StructureScans | null): void {
        this.structures.use(scans);
    }

    private all(): MeshLambertMaterial[] {
        return [
            this.ballast,
            this.ballastSleepers,
            this.slab,
            this.slabSleepers,
            this.bed,
            this.rails,
            this.catenary,
            this.detailSleepers,
            this.detailRails,
            this.girders,
            this.piers,
            this.banks,
            this.tunnels,
        ];
    }

    /** Give the offset materials a factor equal to their units, or none. */
    private setOffsetFactor(on: boolean): void {
        if (on === this.offsetFactorOn) return;
        this.offsetFactorOn = on;
        for (const material of this.all()) {
            if (!material.polygonOffset) continue;
            material.polygonOffsetFactor = on ? material.polygonOffsetUnits : 0;
        }
    }
}
