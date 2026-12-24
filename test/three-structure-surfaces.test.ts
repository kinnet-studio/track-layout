import { describe, expect, it } from 'bun:test';
import { type DataTexture, RepeatWrapping, ShaderLib, Texture } from 'three';

import { TrackMaterials } from '../src/three/materials.js';
import { GRAIN_SIZE, grainTexture } from '../src/three/structure/grain.js';
import { StructureMesh } from '../src/three/structure/structure-mesh.js';

describe('the grain', () => {
    const { data } = grainTexture().image as { data: Uint8Array };
    const at = (x: number, y: number, channel: number) =>
        data[4 * (y * GRAIN_SIZE + x) + channel]!;

    it('is the same every time', () => {
        expect(grainTexture().image.data).toEqual(data);
    });

    it('keeps the colour it is drawn over, and still shows', () => {
        for (const channel of [0, 1, 2]) {
            let sum = 0;
            let squares = 0;
            for (let n = channel; n < data.length; n += 4) {
                sum += data[n]!;
                squares += data[n]! ** 2;
            }
            const count = data.length / 4;
            const mean = sum / count;
            expect(Math.abs(mean - 127.5)).toBeLessThan(2);
            expect(Math.sqrt(squares / count - mean ** 2)).toBeGreaterThan(40);
        }
    });

    it('repeats without a seam', () => {
        const last = GRAIN_SIZE - 1;
        for (const channel of [0, 1, 2]) {
            let inside = 0;
            let over = 0;
            for (let i = 0; i < GRAIN_SIZE; i++) {
                for (const half of [20, 50, 64, 100]) {
                    inside = Math.max(
                        inside,
                        Math.abs(
                            at(half, i, channel) - at(half + 1, i, channel)
                        ),
                        Math.abs(
                            at(i, half, channel) - at(i, half + 1, channel)
                        )
                    );
                }
                over = Math.max(
                    over,
                    Math.abs(at(last, i, channel) - at(0, i, channel)),
                    Math.abs(at(i, last, channel) - at(i, 0, channel))
                );
            }
            // No bigger a step than elsewhere.
            expect(over).toBeLessThan(1.5 * inside);
        }
    });
});

describe('the look of the structures', () => {
    type Uniforms = Record<string, { value: unknown }>;
    /** Every structure material's uniforms, as when it is first drawn. */
    const compiled = (materials: TrackMaterials) =>
        [materials.girders, materials.piers, materials.banks].map(material => {
            const shader = { ...ShaderLib.lambert, uniforms: {} as Uniforms };
            material.onBeforeCompile(shader as never, null as never);
            for (const name of ['uGrain', 'uConcrete', 'uConcreteNormal'])
                expect(shader.fragmentShader).toContain(`${name};`);
            return shader.uniforms;
        });
    const freed = (texture: Texture) => {
        const heard = { times: 0 };
        texture.addEventListener('dispose', () => heard.times++);
        return heard;
    };

    it('shares one noise, made when first drawn and freed at the end', () => {
        const materials = new TrackMaterials();
        const grains = compiled(materials).map(
            ({ uGrain }) => uGrain!.value as DataTexture
        );
        expect(new Set(grains).size).toBe(1);
        expect(grains[0]!.wrapS).toBe(RepeatWrapping);
        const heard = freed(grains[0]!);
        materials.dispose();
        expect(heard.times).toBe(1);
    });

    it('takes photographs before and after it is first drawn', () => {
        const scans = {
            concrete: new Texture(),
            concreteNormal: new Texture(),
            grass: new Texture(),
        };
        const materials = new TrackMaterials();
        materials.setScans(scans);
        const all = compiled(materials);
        const drawn = () =>
            all.map(({ uConcrete, uConcreteNormal, uGrass }) => [
                uConcrete!.value,
                uConcreteNormal!.value,
                uGrass?.value,
            ]);
        const { concrete, concreteNormal, grass } = scans;
        const wanted = [concrete, concreteNormal, grass];
        expect(drawn()).toEqual([wanted, wanted, wanted]);

        materials.setScans(null);
        for (const value of drawn().flat()) {
            // One pixel, which leaves the plain colours as they are.
            expect((value as DataTexture).image.width).toBe(1);
        }
        materials.setScans(scans);
        expect(drawn()).toEqual([wanted, wanted, wanted]);

        // They are whoever loaded them's to free.
        const heard = wanted.map(freed);
        materials.dispose();
        expect(heard.map(({ times }) => times)).toEqual([0, 0, 0]);
    });
});

describe('StructureMesh.face', () => {
    it('measures a leaning face along its edge, and down from its crest', () => {
        const mesh = new StructureMesh();
        mesh.face(
            [
                [1, 0, 0],
                [3, 0, 0],
                [4, -1, 2],
                [0, -1, 2],
            ],
            [0, -1, 0.5],
            2,
            0,
            10
        );
        const surface = mesh.geometry().getAttribute('aSurface');
        const rows = [0, 1, 2, 3].map(i => [
            surface.getX(i),
            surface.getY(i),
            surface.getZ(i),
        ]);
        expect(rows).toEqual([
            [10, 2, 0],
            [12, 2, 0],
            [13, 0, 2],
            [9, 0, 2],
        ]);
    });

    it('measures a level face along and across', () => {
        const mesh = new StructureMesh();
        mesh.face(
            [
                [1, 5, 3],
                [1, 9, 3],
                [-1, 9, 3],
                [-1, 5, 3],
            ],
            [0, 0, -1],
            3
        );
        const surface = mesh.geometry().getAttribute('aSurface');
        const rows = [0, 1, 2, 3].map(i => [
            surface.getX(i),
            Math.abs(surface.getY(i)),
        ]);
        expect(rows).toEqual([
            [0, 0],
            [4, 0],
            [4, 2],
            [0, 2],
        ]);
    });

    it('measures an upright face across, whichever edge comes first', () => {
        const mesh = new StructureMesh();
        mesh.face(
            [
                [5, 1, 0],
                [5, 1, 2],
                [5, 4, 2],
                [5, 4, 0],
            ],
            [1, 0, 0],
            2
        );
        const surface = mesh.geometry().getAttribute('aSurface');
        const rows = [0, 1, 2, 3].map(i => [
            Math.abs(surface.getX(i)),
            surface.getY(i),
        ]);
        expect(rows).toEqual([
            [0, 2],
            [0, 0],
            [3, 0],
            [3, 2],
        ]);
    });
});
