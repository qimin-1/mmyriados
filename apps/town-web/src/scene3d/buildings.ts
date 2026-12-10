/**
 * The building kits: one archetype per kind of zone.
 *
 * Every zone gets its own kit, so the town never produces the same skyline twice. Kits are
 * archetypes rather than fixed models: proportions, roof form, wall tone and orientation are all
 * drawn from the zone's seed, so even two zones that share an archetype read as different
 * buildings.
 *
 * The detail level here is what makes the board read as a model rather than as boxes: every block
 * gets a base course, a cornice at the top, a parapet above it, corner piers and rooftop plant.
 *
 * Materials and geometry helpers live in `kitMaterials.ts` and `kitTools.ts`; the shared types are
 * in `kitTypes.ts`. That split keeps every file within the project's 800-line ceiling.
 */
import * as THREE from 'three';

import { rng } from './textures';
import type { Built, Kit, KitShared } from './kitTypes';
import { buildShared } from './kitMaterials';
import {
  articulate,
  balconies,
  barrelRoof,
  box,
  cyl,
  entrance,
  gableRoof,
  hipRoof,
  mass,
  planters,
  rooftop,
} from './kitTools';

export { buildShared };
export type { Built, Kit, KitShared };

/** Build one district. `size` is the plot edge in world units. */
export function buildDistrict(kit: Kit, size: number, seed: number, shared: KitShared): Built {
  const group = new THREE.Group();
  const r = rng(seed);
  const windowMats: THREE.MeshStandardMaterial[] = [];
  const track = (m: THREE.Mesh): THREE.Mesh => {
    const mat = m.userData.windowMat as THREE.MeshStandardMaterial | undefined;
    if (mat !== undefined) windowMats.push(mat);
    return m;
  };
  const s = size;
  let height = 0;
  /** 0.86–1.0: no two districts are exactly the same size. */
  const k = 0.86 + r() * 0.14;
  /** A small turn so the plots are not all square to the board. */
  const turn = (r() - 0.5) * 0.22;
  /** Where the building sits on its plot, so the plot is not always filled corner to corner. */
  const offX = (r() - 0.5) * s * 0.08;
  const offZ = (r() - 0.5) * s * 0.08;
  const walls = [shared.wall, shared.wallB, shared.wallC, shared.wallD];
  const wallA = walls[Math.floor(r() * walls.length)] ?? shared.wall;
  let wallB = walls[Math.floor(r() * walls.length)] ?? shared.wallB;
  if (wallB === wallA) wallB = walls[(walls.indexOf(wallA) + 1) % walls.length] ?? shared.wallB;
  const roofMat = r() < 0.4 ? shared.roof : r() < 0.5 ? shared.roofB : shared.roofC;

  const body = new THREE.Group();
  body.rotation.y = turn;
  body.position.set(offX, 0, offZ);
  group.add(body);

  // A base course under every kit: it grounds the building on its plot and gives the miniature
  // the two-tone banding that reads as architectural detail at board scale.
  box(s * 0.9 * k, 5, s * 0.9 * k, shared.dark, 0, 0, 0, body);

  switch (kit) {
    case 'tower': {
      // A tall core with a setback, two lower wings and a crown.
      const coreW = s * 0.32 * k;
      const coreH = s * (1.05 + r() * 0.3);
      track(mass(coreW, coreH, coreW, wallA, 0, 0, body, shared));
      articulate(coreW, coreH, coreW, 0, 0, 0, body, shared);
      for (const fx of [-0.5, 0, 0.5]) {
        box(1.6, coreH - 8, 1.4, shared.trim, fx * coreW, 6, coreW / 2 + 0.6, body);
      }
      balconies(0, coreW / 2, 0, coreW * 0.5, 6, body, shared);

      const crownW = coreW * 0.72;
      const crownH = coreH * 0.22;
      track(mass(crownW, crownH, crownW, wallB, 0, 0, body, shared, coreH));
      articulate(crownW, crownH, crownW, 0, 0, coreH, body, shared, { piers: false });
      cyl(1.5, s * 0.26, shared.metal, 0, coreH + crownH + 4, 0, body, 10);
      box(crownW * 0.78, 1.4, crownW * 0.78, shared.accent, 0, coreH + crownH + 0.4, 0, body);

      const wingH = s * 0.46;
      track(mass(s * 0.28 * k, wingH, s * 0.22, wallB, -s * 0.3, s * 0.08, body, shared));
      articulate(s * 0.28 * k, wingH, s * 0.22, -s * 0.3, s * 0.08, 0, body, shared);
      track(mass(s * 0.22, wingH * 0.76, s * 0.28 * k, wallA, s * 0.3, -s * 0.06, body, shared));
      articulate(s * 0.22, wingH * 0.76, s * 0.28 * k, s * 0.3, -s * 0.06, 0, body, shared);
      entrance(0, coreW / 2, 0, body, shared);
      rooftop(body, crownW, crownW, coreH + crownH + 4, shared, r);
      height = coreH + crownH + s * 0.26;
      break;
    }

    case 'citadel': {
      // A stepped ziggurat: three diminishing tiers and a spire. Reads as "the one in charge".
      let y = 0;
      let w = s * 0.74 * k;
      const tiers = 4;
      for (let i = 0; i < tiers; i += 1) {
        const h = s * (0.3 - i * 0.045);
        track(mass(w, h, w, i % 2 === 0 ? wallA : wallB, 0, 0, body, shared, y));
        articulate(w, h, w, 0, 0, y, body, shared, { piers: i === 0 });
        // a planted terrace on each setback
        if (i > 0) {
          for (let p = 0; p < 6; p += 1) {
            const a = (p / 6) * Math.PI * 2;
            box(
              6,
              1.6,
              6,
              shared.trim,
              Math.cos(a) * (w / 2 + 5),
              y,
              Math.sin(a) * (w / 2 + 5),
              body,
            );
          }
        }
        y += h;
        w *= 0.74;
      }
      hipRoof(w * 0.9, w * 0.9, s * 0.16, roofMat, 0, y, 0, body, 0.15);
      cyl(1.4, s * 0.3, shared.metal, 0, y + s * 0.14, 0, body, 8);
      const tip = new THREE.Mesh(new THREE.SphereGeometry(2.6, 12, 12), shared.accent);
      tip.position.set(0, y + s * 0.14 + s * 0.3, 0);
      body.add(tip);
      entrance(0, s * 0.74 * k * 0.5, 0, body, shared);
      height = y + s * 0.44;
      break;
    }

    case 'hall': {
      // Colonnade hall with a stepped roof, a lantern and a pediment.
      const w = s * 0.66 * k;
      const d = s * 0.42;
      const h = s * 0.36;
      track(mass(w, h, d, wallA, 0, 0, body, shared));
      articulate(w, h, d, 0, 0, 0, body, shared, { parapet: false });
      const cols = 7;
      for (let i = 0; i < cols; i += 1) {
        const x = -w / 2 + (w / (cols - 1)) * i;
        for (const sz of [-1, 1]) {
          cyl(2.6, h - 4, shared.trim, x, 4.5, sz * (d / 2 + 5), body, 12);
          box(6.4, 1.8, 6.4, shared.trim, x, h - 2, sz * (d / 2 + 5), body);
          box(6.8, 2, 6.8, shared.trim, x, 0, sz * (d / 2 + 5), body);
        }
      }
      box(w + 14, 3.4, d + 20, shared.trim, 0, h, 0, body);
      gableRoof(w + 14, d + 20, s * 0.13, roofMat, 0, h + 3.4, 0, body);
      box(w * 0.16, 3, d * 0.16, shared.accent, 0, h + 3.4 + s * 0.13, 0, body);
      entrance(0, d / 2, 0, body, shared);
      height = h + 3.4 + s * 0.16;
      break;
    }

    case 'campus': {
      // Three data halls with cooling units, a glazed link and a plant yard.
      for (let i = 0; i < 3; i += 1) {
        const x = (i - 1) * s * 0.31;
        const w = s * 0.26 * k;
        const d = s * 0.6;
        const h = s * (0.3 + (i === 1 ? 0.06 : 0));
        track(mass(w, h, d, i === 1 ? wallB : wallA, x, 0, body, shared));
        articulate(w, h, d, x, 0, 0, body, shared);
        for (let j = 0; j < 3; j += 1) {
          const cz = (j - 1) * d * 0.3;
          cyl(3.6, 4.4, shared.metal, x, h + 4, cz, body, 16);
          const fan = new THREE.Mesh(new THREE.CylinderGeometry(3, 3, 0.6, 16), shared.dark);
          fan.position.set(x, h + 8.6, cz);
          body.add(fan);
          const ring = new THREE.Mesh(new THREE.TorusGeometry(3.6, 0.35, 8, 20), shared.trim);
          ring.rotation.x = Math.PI / 2;
          ring.position.set(x, h + 8.4, cz);
          body.add(ring);
        }
      }
      box(s * 0.9 * k, s * 0.1, s * 0.09, shared.glass, 0, s * 0.14, s * 0.38, body);
      box(s * 0.92 * k, 1.4, s * 0.11, shared.trim, 0, s * 0.24, s * 0.38, body);
      entrance(0, s * 0.38 + s * 0.045, 0, body, shared);
      height = s * 0.36 + 12;
      break;
    }

    case 'observatory': {
      // A drum with a slotted dome, a radio dish and a low service wing.
      const r0 = s * 0.26 * k;
      cyl(r0, s * 0.3, wallA, 0, 0, 0, body, 36);
      cyl(r0 + 2.4, 2.2, shared.trim, 0, s * 0.3, 0, body, 36);
      cyl(r0 + 1.2, 2, shared.trim, 0, 4, 0, body, 36);
      const dome = new THREE.Mesh(
        new THREE.SphereGeometry(r0, 36, 18, 0, Math.PI * 2, 0, Math.PI / 2),
        shared.metal,
      );
      dome.position.set(0, s * 0.3 + 2.2, 0);
      dome.castShadow = true;
      body.add(dome);
      // the observing slit
      box(4, r0 * 0.9, r0 * 1.1, shared.dark, 0, s * 0.3 + r0 * 0.5, r0 * 0.55, body);
      // a dish on a pedestal beside it
      const ped = cyl(3, 22, shared.metal, -s * 0.32, 0, s * 0.2, body, 10);
      ped.rotation.z = 0.12;
      const dish = new THREE.Mesh(
        new THREE.SphereGeometry(20, 24, 12, 0, Math.PI * 2, 0, 1.0),
        shared.trim,
      );
      dish.position.set(-s * 0.32, 24, s * 0.2);
      dish.rotation.x = Math.PI * 0.78;
      dish.castShadow = true;
      body.add(dish);
      track(mass(s * 0.34, s * 0.18, s * 0.2, wallB, s * 0.3, -s * 0.12, body, shared));
      articulate(s * 0.34, s * 0.18, s * 0.2, s * 0.3, -s * 0.12, 0, body, shared);
      entrance(0, r0, 0, body, shared);
      height = s * 0.3 + r0 + 6;
      break;
    }

    case 'archive': {
      // A long reading room under a barrel vault, with a stack tower at one end.
      const w = s * 0.74 * k;
      const d = s * 0.36;
      const h = s * 0.3;
      track(mass(w, h, d, wallA, 0, 0, body, shared));
      articulate(w, h, d, 0, 0, 0, body, shared, { parapet: false });
      barrelRoof(w, d, roofMat, 0, h, 0, body);
      // stack tower
      const tw = s * 0.2;
      const th = s * 0.62;
      track(mass(tw, th, tw, wallB, -w / 2 + tw / 2 + 4, -d / 2 - tw / 2 + 10, body, shared));
      articulate(tw, th, tw, -w / 2 + tw / 2 + 4, -d / 2 - tw / 2 + 10, 0, body, shared);
      hipRoof(tw, tw, s * 0.12, roofMat, -w / 2 + tw / 2 + 4, th, -d / 2 - tw / 2 + 10, body);
      entrance(s * 0.12, d / 2, 0, body, shared);
      height = th + s * 0.12;
      break;
    }

    case 'library': {
      // Stepped terraces: three offset slabs that step down like a hillside.
      const w = s * 0.7 * k;
      const tiers = 3;
      for (let i = 0; i < tiers; i += 1) {
        const h = s * 0.26;
        const x = (i - 1) * s * 0.16;
        const z = -i * s * 0.09;
        const d = s * (0.52 - i * 0.08);
        track(mass(w - i * s * 0.1, h, d, i % 2 === 0 ? wallA : wallB, x, z, body, shared, i * h));
        articulate(w - i * s * 0.1, h, d, x, z, i * h, body, shared, {
          piers: i === 0,
          parapet: i === tiers - 1,
        });
        // a planted roof terrace on each step
        if (i < tiers - 1) {
          for (let p = 0; p < 4; p += 1) {
            const crown = new THREE.Mesh(
              new THREE.IcosahedronGeometry(4.5, 1),
              new THREE.MeshStandardMaterial({ color: 0x5a9148, roughness: 0.9 }),
            );
            crown.position.set(x - w * 0.3 + p * w * 0.2, (i + 1) * h + 5, z + d / 2 - 5);
            crown.castShadow = true;
            body.add(crown);
          }
        }
      }
      entrance(0, s * 0.26, 0, body, shared);
      height = tiers * s * 0.26 + 12;
      break;
    }

    case 'cloister': {
      // A square courtyard: four wings round an open garth with a tree in it.
      const w = s * 0.76 * k;
      const d = s * 0.76 * k;
      const h = s * 0.3;
      const wing = s * 0.16;
      track(mass(w, h, wing, wallA, 0, -d / 2 + wing / 2, body, shared));
      articulate(w, h, wing, 0, -d / 2 + wing / 2, 0, body, shared);
      track(mass(w, h, wing, wallA, 0, d / 2 - wing / 2, body, shared));
      articulate(w, h, wing, 0, d / 2 - wing / 2, 0, body, shared);
      track(mass(wing, h, d - wing * 2, wallB, -w / 2 + wing / 2, 0, body, shared));
      articulate(wing, h, d - wing * 2, -w / 2 + wing / 2, 0, 0, body, shared);
      track(mass(wing, h, d - wing * 2, wallB, w / 2 - wing / 2, 0, body, shared));
      articulate(wing, h, d - wing * 2, w / 2 - wing / 2, 0, 0, body, shared);
      // the garth
      const lawn = new THREE.Mesh(
        new THREE.BoxGeometry(w - wing * 2, 1.2, d - wing * 2),
        new THREE.MeshStandardMaterial({ color: 0x5f8f4a, roughness: 0.95 }),
      );
      lawn.position.set(0, 0.6, 0);
      lawn.receiveShadow = true;
      body.add(lawn);
      const trunk = cyl(
        1.6,
        12,
        new THREE.MeshStandardMaterial({ color: 0x6b4a32, roughness: 0.9 }),
        0,
        1.2,
        0,
        body,
        8,
      );
      trunk.castShadow = true;
      const crown = new THREE.Mesh(
        new THREE.IcosahedronGeometry(13, 1),
        new THREE.MeshStandardMaterial({ color: 0x4c8a44, roughness: 0.9 }),
      );
      crown.position.set(0, 22, 0);
      crown.castShadow = true;
      body.add(crown);
      // a bell turret on one corner
      const tw = s * 0.14;
      track(mass(tw, h + s * 0.24, tw, wallA, w / 2 - tw / 2, -d / 2 + tw / 2, body, shared));
      hipRoof(tw, tw, s * 0.12, roofMat, w / 2 - tw / 2, h + s * 0.24, -d / 2 + tw / 2, body);
      entrance(0, d / 2, 0, body, shared);
      height = h + s * 0.36;
      break;
    }

    case 'vault': {
      // A thick block with no windows, heavy corner piers and a circular door.
      const w = s * 0.56 * k;
      const h = s * 0.5;
      const d = s * 0.56 * k;
      box(w, h, d, wallB, 0, 0, 0, body);
      for (let i = 1; i < 5; i += 1) {
        box(w + 1.6, 1.4, d + 1.6, shared.trim, 0, (h / 5) * i, 0, body);
      }
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          box(w * 0.2, h + 6, d * 0.2, shared.dark, sx * w * 0.42, 0, sz * d * 0.42, body);
        }
      }
      box(w + 6, 5, d + 6, shared.roofB, 0, h, 0, body);
      const door = new THREE.Mesh(new THREE.TorusGeometry(w * 0.2, 2.2, 14, 36), shared.metal);
      door.position.set(0, h * 0.42, d / 2 + 1);
      door.castShadow = true;
      body.add(door);
      const hub = new THREE.Mesh(new THREE.CircleGeometry(w * 0.2, 32), shared.glass);
      hub.position.set(0, h * 0.42, d / 2 + 0.6);
      body.add(hub);
      for (let i = 0; i < 6; i += 1) {
        const spoke = new THREE.Mesh(new THREE.BoxGeometry(w * 0.38, 1.2, 1.2), shared.metal);
        spoke.position.set(0, h * 0.42, d / 2 + 1.2);
        spoke.rotation.z = (i * Math.PI) / 6;
        body.add(spoke);
      }
      box(w * 0.5, 1.4, 1.4, shared.accent, 0, h * 0.86, d / 2 + 1, body);
      height = h + 8;
      break;
    }

    case 'dome': {
      // Sensor dome on a drum, with a mast and two sheds.
      const r0 = s * 0.27 * k;
      cyl(r0, s * 0.22, wallB, 0, 0, 0, body, 36);
      cyl(r0 + 2.4, 2.2, shared.trim, 0, s * 0.22, 0, body, 36);
      cyl(r0 + 1.2, 2, shared.trim, 0, 4, 0, body, 36);
      for (let i = 0; i < 12; i += 1) {
        const a = (i / 12) * Math.PI * 2;
        box(
          2.4,
          s * 0.18,
          1.6,
          shared.trim,
          Math.cos(a) * (r0 + 0.4),
          4,
          Math.sin(a) * (r0 + 0.4),
          body,
        );
      }
      const dome = new THREE.Mesh(
        new THREE.SphereGeometry(r0, 36, 18, 0, Math.PI * 2, 0, Math.PI / 2),
        shared.glass,
      );
      dome.position.set(0, s * 0.22 + 2.2, 0);
      dome.castShadow = true;
      body.add(dome);
      for (let i = 0; i < 8; i += 1) {
        const rib = new THREE.Mesh(
          new THREE.TorusGeometry(r0 + 0.3, 0.5, 6, 24, Math.PI / 2),
          shared.trim,
        );
        rib.position.set(0, s * 0.22 + 2.2, 0);
        rib.rotation.y = (i / 8) * Math.PI * 2;
        body.add(rib);
      }
      cyl(1.2, s * 0.5, shared.metal, 0, s * 0.22 + r0, 0, body, 8);
      const beacon = new THREE.Mesh(new THREE.SphereGeometry(2.4, 14, 14), shared.accent);
      beacon.position.set(0, s * 0.22 + r0 + s * 0.5, 0);
      body.add(beacon);
      track(mass(s * 0.24, s * 0.16, s * 0.2, wallA, -s * 0.33, s * 0.16, body, shared));
      articulate(s * 0.24, s * 0.16, s * 0.2, -s * 0.33, s * 0.16, 0, body, shared);
      track(mass(s * 0.2, s * 0.2, s * 0.24, wallB, s * 0.32, -s * 0.14, body, shared));
      articulate(s * 0.2, s * 0.2, s * 0.24, s * 0.32, -s * 0.14, 0, body, shared);
      height = s * 0.22 + r0 + s * 0.5;
      break;
    }

    case 'lab': {
      // Stepped research block with a glazed atrium and a roof garden strip.
      const w = s * 0.6 * k;
      const h1 = s * 0.3;
      const h2 = s * 0.2;
      track(mass(w, h1, s * 0.5, wallA, 0, 0, body, shared));
      articulate(w, h1, s * 0.5, 0, 0, 0, body, shared);
      track(mass(w * 0.62, h2, s * 0.36, wallB, -w * 0.12, 0, body, shared, h1));
      articulate(w * 0.62, h2, s * 0.36, -w * 0.12, 0, h1, body, shared, { piers: false });
      box(w * 0.3, h1 + h2, s * 0.2, shared.glass, w * 0.34, 0, s * 0.16, body);
      for (let i = 1; i < 6; i += 1) {
        box(w * 0.32, 0.8, s * 0.22, shared.trim, w * 0.34, ((h1 + h2) / 6) * i, s * 0.16, body);
      }
      box(w * 0.6, 1.6, s * 0.32, shared.accent, -w * 0.12, h1 + h2, 0, body);
      balconies(-w * 0.12, s * 0.18, h1, w * 0.4, 3, body, shared);
      entrance(w * 0.34, s * 0.26, 0, body, shared);
      rooftop(body, w * 0.6, s * 0.36, h1 + h2 + 4, shared, r);
      height = h1 + h2 + 16;
      break;
    }

    case 'factory': {
      // Saw-tooth shed, two silos, a chimney and a loading dock.
      const w = s * 0.6 * k;
      const d = s * 0.4;
      const h = s * 0.28;
      track(mass(w, h, d, wallA, -s * 0.1, -s * 0.1, body, shared));
      articulate(w, h, d, -s * 0.1, -s * 0.1, 0, body, shared, { parapet: false });
      for (let i = 0; i < 4; i += 1) {
        const prism = new THREE.Mesh(
          new THREE.CylinderGeometry(d * 0.13, d * 0.13, w * 0.24, 3),
          roofMat,
        );
        prism.rotation.z = Math.PI / 2;
        prism.position.set(-s * 0.1 - w * 0.36 + i * w * 0.24, h + d * 0.06, -s * 0.1);
        prism.castShadow = true;
        body.add(prism);
        box(
          w * 0.22,
          d * 0.1,
          0.8,
          shared.glass,
          -s * 0.1 - w * 0.36 + i * w * 0.24,
          h + 1,
          -s * 0.1 - d * 0.11,
          body,
        );
      }
      cyl(s * 0.075, s * 0.52, shared.metal, s * 0.3, 0, s * 0.22, body, 18);
      cyl(s * 0.082, 3, shared.accent, s * 0.3, s * 0.5, s * 0.22, body, 18);
      cyl(s * 0.1, s * 0.36, wallB, s * 0.3, 0, -s * 0.22, body, 20);
      cyl(s * 0.1, s * 0.36, wallB, s * 0.12, 0, -s * 0.3, body, 20);
      for (const z of [-s * 0.22, -s * 0.3]) {
        cyl(
          s * 0.104,
          1.2,
          shared.metal,
          s * 0.3 - (z === -s * 0.3 ? s * 0.18 : 0),
          s * 0.12,
          z,
          body,
          20,
        );
        cyl(
          s * 0.104,
          1.2,
          shared.metal,
          s * 0.3 - (z === -s * 0.3 ? s * 0.18 : 0),
          s * 0.26,
          z,
          body,
          20,
        );
      }
      box(s * 0.3, s * 0.12, s * 0.16, shared.dark, -s * 0.24, 0, s * 0.28, body);
      box(s * 0.32, 1.2, s * 0.18, shared.trim, -s * 0.24, s * 0.12, s * 0.28, body);
      entrance(-s * 0.1, s * 0.1, 0, body, shared);
      height = s * 0.52 + 4;
      break;
    }

    case 'workshop': {
      // A yard of mismatched sheds under a gantry: a place where things get built.
      const w = s * 0.74 * k;
      const d = s * 0.74 * k;
      const wallH = s * 0.07;
      box(w, wallH, 2.4, shared.dark, 0, 0, d / 2, body);
      box(w, wallH, 2.4, shared.dark, 0, 0, -d / 2, body);
      box(2.4, wallH, d, shared.dark, w / 2, 0, 0, body);
      box(2.4, wallH, d, shared.dark, -w / 2, 0, 0, body);
      const sheds: [number, number, number, number, number][] = [
        [-0.26, -0.24, 0.3, 0.2, 0.3],
        [0.22, -0.26, 0.24, 0.18, 0.22],
        [-0.24, 0.2, 0.22, 0.26, 0.18],
        [0.2, 0.2, 0.3, 0.22, 0.26],
      ];
      for (const [fx, fz, fw, fd, fh] of sheds) {
        const sw = w * fw;
        const sd = d * fd;
        const sh = s * fh;
        track(mass(sw, sh, sd, r() < 0.5 ? wallA : wallB, w * fx, d * fz, body, shared));
        articulate(sw, sh, sd, w * fx, d * fz, 0, body, shared, { piers: false, parapet: false });
        gableRoof(sw, sd, sh * 0.42, r() < 0.5 ? roofMat : shared.roofB, w * fx, sh, d * fz, body);
      }
      // gantry crane over the middle
      box(w * 0.84, 2.2, 2.2, shared.metal, 0, s * 0.36, 0, body);
      box(2.2, s * 0.36, 2.2, shared.metal, -w * 0.4, 0, 0, body);
      box(2.2, s * 0.36, 2.2, shared.metal, w * 0.4, 0, 0, body);
      box(4, 3, 4, shared.accent, w * 0.12, s * 0.36 - 3, 0, body);
      entrance(0, d / 2, 0, body, shared);
      height = s * 0.4;
      break;
    }

    case 'relay': {
      // A lattice mast with dishes, over a low equipment bunker.
      const w = s * 0.46 * k;
      const d = s * 0.34;
      const h = s * 0.2;
      track(mass(w, h, d, wallA, 0, s * 0.1, body, shared));
      articulate(w, h, d, 0, s * 0.1, 0, body, shared);
      const mastH = s * 0.95;
      for (const [lx, lz] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ] as const) {
        const leg = box(1.6, mastH, 1.6, shared.metal, lx * 12, 0, -s * 0.2 + lz * 12, body);
        leg.rotation.z = -lx * 0.045;
        leg.rotation.x = lz * 0.045;
      }
      for (let i = 1; i < 6; i += 1) {
        const y = (mastH / 6) * i;
        const span = 24 - i * 2.4;
        box(span, 1, 1, shared.metal, 0, y, -s * 0.2 - span / 2 + 1, body);
        box(span, 1, 1, shared.metal, 0, y, -s * 0.2 + span / 2 - 1, body);
        box(1, 1, span, shared.metal, -span / 2 + 1, y, -s * 0.2, body);
        box(1, 1, span, shared.metal, span / 2 - 1, y, -s * 0.2, body);
      }
      for (const [a, y] of [
        [0.4, 0.5],
        [2.6, 0.62],
        [4.4, 0.74],
      ] as const) {
        const dish = new THREE.Mesh(
          new THREE.SphereGeometry(11, 20, 10, 0, Math.PI * 2, 0, 1.0),
          shared.trim,
        );
        dish.position.set(Math.cos(a) * 14, mastH * y, -s * 0.2 + Math.sin(a) * 14);
        dish.rotation.set(Math.PI * 0.72, -a, 0);
        dish.castShadow = true;
        body.add(dish);
      }
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(2.6, 12, 12), shared.accent);
      lamp.position.set(0, mastH + 3, -s * 0.2);
      body.add(lamp);
      entrance(0, s * 0.1 + d / 2, 0, body, shared);
      height = mastH + 8;
      break;
    }

    case 'sandbox': {
      // A walled yard with a gantry and test cells.
      const w = s * 0.7 * k;
      const d = s * 0.7 * k;
      const wallH = s * 0.1;
      box(w, wallH, 2.4, shared.dark, 0, 0, d / 2, body);
      box(w, wallH, 2.4, shared.dark, 0, 0, -d / 2, body);
      box(2.4, wallH, d, shared.dark, w / 2, 0, 0, body);
      box(2.4, wallH, d, shared.dark, -w / 2, 0, 0, body);
      box(w + 1, 1, 3.4, shared.trim, 0, wallH, d / 2, body);
      box(w + 1, 1, 3.4, shared.trim, 0, wallH, -d / 2, body);
      box(3.4, 1, d + 1, shared.trim, w / 2, wallH, 0, body);
      box(3.4, 1, d + 1, shared.trim, -w / 2, wallH, 0, body);
      for (let i = 0; i < 4; i += 1) {
        const x = (i - 1.5) * w * 0.22;
        const ch = s * 0.16 + (i % 2) * s * 0.06;
        track(mass(w * 0.16, ch, d * 0.16, i % 2 ? wallB : wallA, x, 0, body, shared));
        articulate(w * 0.16, ch, d * 0.16, x, 0, 0, body, shared, { piers: false });
      }
      box(w * 0.8, 2.2, 2.2, shared.metal, 0, s * 0.3, -d * 0.2, body);
      box(2.2, s * 0.3, 2.2, shared.metal, -w * 0.38, 0, -d * 0.2, body);
      box(2.2, s * 0.3, 2.2, shared.metal, w * 0.38, 0, -d * 0.2, body);
      box(4, 3, 4, shared.accent, w * 0.1, s * 0.3 - 3, -d * 0.2, body);
      height = s * 0.32;
      break;
    }

    case 'replica': {
      // Twin blocks mirrored across a glazed spine: the same building, twice, facing each other.
      const w = s * 0.26 * k;
      const d = s * 0.62 * k;
      const h = s * (0.52 + r() * 0.12);
      for (const sx of [-1, 1]) {
        const x = sx * s * 0.26;
        track(mass(w, h, d, sx < 0 ? wallA : wallB, x, 0, body, shared));
        articulate(w, h, d, x, 0, 0, body, shared);
        hipRoof(w, d, s * 0.1, roofMat, x, h, 0, body, 0.35);
      }
      box(s * 0.26, s * 0.34, s * 0.2, shared.glass, 0, 0, -s * 0.1, body);
      box(s * 0.28, 1.6, s * 0.22, shared.trim, 0, s * 0.34, -s * 0.1, body);
      entrance(0, d / 2, 0, body, shared);
      height = h + s * 0.1;
      break;
    }

    case 'tribunal': {
      // A colonnaded court: a low U of offices round a flagged yard with a raised dais.
      const w = s * 0.76 * k;
      const d = s * 0.7 * k;
      const h = s * 0.26;
      track(mass(w, h, s * 0.18, wallA, 0, -d / 2 + s * 0.09, body, shared));
      articulate(w, h, s * 0.18, 0, -d / 2 + s * 0.09, 0, body, shared);
      gableRoof(w, s * 0.18, s * 0.08, roofMat, 0, h, -d / 2 + s * 0.09, body);
      for (const sx of [-1, 1]) {
        const x = sx * (w / 2 - s * 0.08);
        track(mass(s * 0.16, h * 0.8, d - s * 0.18, wallB, x, s * 0.09, body, shared));
        articulate(s * 0.16, h * 0.8, d - s * 0.18, x, s * 0.09, 0, body, shared);
      }
      // the dais
      box(w * 0.5, 3, s * 0.2, shared.trim, 0, 0, s * 0.06, body);
      box(w * 0.36, 3, s * 0.12, shared.trim, 0, 3, s * 0.06, body);
      for (let i = 0; i < 6; i += 1) {
        cyl(2.2, 16, shared.trim, -w * 0.2 + (i / 5) * w * 0.4, 6, s * 0.12, body, 10);
      }
      box(w * 0.46, 1.4, s * 0.08, shared.accent, 0, 22, s * 0.12, body);
      entrance(0, d / 2 - s * 0.02, 0, body, shared);
      height = h + s * 0.08;
      break;
    }
  }

  // Planters along the front of the plot, so no kit is all hardscape.
  planters(s * 0.7 * k, s * 0.42, 3 + Math.floor(r() * 3), body, shared, r);

  return { group, height, windowMats };
}
