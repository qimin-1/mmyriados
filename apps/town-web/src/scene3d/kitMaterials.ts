/**
 * Shared material set for every building kit.
 *
 * Split out of `buildings.ts` to keep each source file within the project's 800-line ceiling
 * (enforced by `tests/architecture-rails.test.ts`). One set is built per scene and shared by all
 * kits, which is what keeps a district's wall tones consistent with its neighbours'.
 */
import * as THREE from 'three';

import { facadeTextures } from './textures';
import type { KitShared } from './kitTypes';

export function buildShared(): KitShared {
  const f1 = facadeTextures(11);
  const f2 = facadeTextures(29);
  const f3 = facadeTextures(53);
  const f4 = facadeTextures(71);

  const facade = (
    f: ReturnType<typeof facadeTextures>,
    color: number,
  ): THREE.MeshStandardMaterial =>
    new THREE.MeshStandardMaterial({
      color,
      map: f.map,
      roughnessMap: f.roughnessMap,
      roughness: 1,
      metalness: 0.04,
      emissive: new THREE.Color(0xffffff),
      emissiveMap: f.emissiveMap,
      emissiveIntensity: 0,
    });

  const wall = facade(f1, 0xece6da);
  const wallB = facade(f2, 0xb9c4d2);
  const wallC = facade(f3, 0xd9a48a);
  const wallD = facade(f4, 0xb7c7b4);

  const glass = new THREE.MeshStandardMaterial({
    color: 0x86adc9,
    roughness: 0.1,
    metalness: 0.88,
    envMapIntensity: 1.5,
  });
  const metal = new THREE.MeshStandardMaterial({
    color: 0x9aa4b2,
    roughness: 0.34,
    metalness: 0.9,
  });
  // The base course and roof deck used to be near-black, which turned every plot into a dark
  // slab from above. Mid warm stone keeps the two-tone banding without swallowing the shadows.
  const dark = new THREE.MeshStandardMaterial({
    color: 0x7d7b76,
    roughness: 0.74,
    metalness: 0.12,
  });
  const roof = new THREE.MeshStandardMaterial({ color: 0x979da6, roughness: 0.86, metalness: 0.1 });
  const roofB = new THREE.MeshStandardMaterial({
    color: 0x5d6672,
    roughness: 0.8,
    metalness: 0.12,
  });
  const roofC = new THREE.MeshStandardMaterial({
    color: 0xa9644c,
    roughness: 0.84,
    metalness: 0.06,
  });
  /** Stone trim: cornices, sills, piers. Slightly lighter and smoother than the wall. */
  const trim = new THREE.MeshStandardMaterial({
    color: 0xf2efe8,
    roughness: 0.62,
    metalness: 0.05,
  });
  const accent = new THREE.MeshStandardMaterial({
    color: 0x52d6c0,
    roughness: 0.4,
    metalness: 0.2,
    emissive: new THREE.Color(0x52d6c0),
    emissiveIntensity: 0.6,
  });
  const door = new THREE.MeshStandardMaterial({
    color: 0x3a2f28,
    roughness: 0.5,
    metalness: 0.3,
  });
  const glow = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 });

  const windowMats = [f1, f2, f3, f4].map(
    (f) =>
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: f.map,
        roughnessMap: f.roughnessMap,
        roughness: 1,
        metalness: 0.05,
        emissive: new THREE.Color(0xffffff),
        emissiveMap: f.emissiveMap,
        emissiveIntensity: 0,
      }),
  );

  return {
    wall,
    wallB,
    wallC,
    wallD,
    glass,
    metal,
    dark,
    roof,
    roofB,
    roofC,
    trim,
    accent,
    door,
    windowMats,
    glow,
  };
}
