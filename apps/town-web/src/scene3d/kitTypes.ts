/**
 * Types shared by the building kits and their helpers.
 *
 * Kept in its own file so `kitMaterials.ts` and `kitTools.ts` can both depend on the contract
 * without importing each other, and so `buildings.ts` stays within the project's 800-line
 * source-file ceiling (enforced by `tests/architecture-rails.test.ts`).
 */
import type * as THREE from 'three';

export type Kit =
  | 'tower'
  | 'citadel'
  | 'hall'
  | 'campus'
  | 'observatory'
  | 'archive'
  | 'library'
  | 'cloister'
  | 'vault'
  | 'dome'
  | 'lab'
  | 'factory'
  | 'workshop'
  | 'relay'
  | 'sandbox'
  | 'replica'
  | 'tribunal';

export interface KitShared {
  wall: THREE.MeshStandardMaterial;
  wallB: THREE.MeshStandardMaterial;
  /** Warm terracotta, for the districts that should not be another grey box. */
  wallC: THREE.MeshStandardMaterial;
  /** Pale sage, the fourth wall tone. */
  wallD: THREE.MeshStandardMaterial;
  glass: THREE.MeshStandardMaterial;
  metal: THREE.MeshStandardMaterial;
  dark: THREE.MeshStandardMaterial;
  roof: THREE.MeshStandardMaterial;
  roofB: THREE.MeshStandardMaterial;
  roofC: THREE.MeshStandardMaterial;
  trim: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
  door: THREE.MeshStandardMaterial;
  windowMats: THREE.MeshStandardMaterial[];
  glow: THREE.MeshBasicMaterial;
}

export interface Built {
  group: THREE.Group;
  /** Height of the tallest point, for the label and the beacon. */
  height: number;
  windowMats: THREE.MeshStandardMaterial[];
}
