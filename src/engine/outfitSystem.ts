import * as THREE from 'three';
import {
  BAREBONE_BONE_NAMES,
  getBareboneJointWorldPositions,
  getBareboneProportions,
} from './bareboneSystem.ts';
import type {
  BareboneBoneName,
  BareboneGender,
  BareboneRegionTag,
} from './bareboneSystem.ts';

export interface SkinnedMeshPartData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  skinIndices: Uint16Array;
  skinWeights: Float32Array;
  indices: Uint32Array;
  groups: { start: number; count: number; materialIndex: number }[];
  vertexCount: number;
  triangleCount: number;
}

export interface StaticMeshPartData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  groups: { start: number; count: number; materialIndex: number }[];
}

export type TopOutfitStyle = 'tactical' | 'shadow_jacket' | 'sakura_ronin';
export type PantsOutfitStyle = 'tactical' | 'cargo_strike' | 'hakama';

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

const BONE_INDEX_MAP: Record<BareboneBoneName, number> = BAREBONE_BONE_NAMES.reduce(
  (acc, name, idx) => {
    acc[name] = idx;
    return acc;
  },
  {} as Record<BareboneBoneName, number>
);

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

class SculptedMeshBuilder {
  coords: number[] = [];
  uvs: number[] = [];
  regions: BareboneRegionTag[] = [];
  seamPeers: Map<number, number> = new Map();
  // Tris grouped by materialIndex so we build clean BufferGeometry groups
  trisByMat: Map<number, number[]> = new Map();
  weightOverrides: Map<number, [BareboneBoneName, number][]> = new Map();

  addVertex(
    x: number,
    y: number,
    z: number,
    u: number,
    v: number,
    region: BareboneRegionTag,
    weightHint?: [BareboneBoneName, number][]
  ): number {
    const idx = this.coords.length / 3;
    this.coords.push(x, y, z);
    this.uvs.push(u, v);
    this.regions.push(region);
    if (weightHint) {
      this.weightOverrides.set(idx, weightHint);
    }
    return idx;
  }

  getPos(idx: number): Vec3 {
    const o = idx * 3;
    return { x: this.coords[o], y: this.coords[o + 1], z: this.coords[o + 2] };
  }

  addTri(a: number, b: number, c: number, matIdx = 0) {
    if (a === b || b === c || c === a) return;
    let list = this.trisByMat.get(matIdx);
    if (!list) {
      list = [];
      this.trisByMat.set(matIdx, list);
    }
    list.push(a, b, c);
  }

  addQuad(a: number, b: number, c: number, d: number, matIdx = 0) {
    const pa = this.getPos(a);
    const pb = this.getPos(b);
    const pc = this.getPos(c);
    const pd = this.getPos(d);
    const dAC = (pa.x - pc.x) ** 2 + (pa.y - pc.y) ** 2 + (pa.z - pc.z) ** 2;
    const dBD = (pb.x - pd.x) ** 2 + (pb.y - pd.y) ** 2 + (pb.z - pd.z) ** 2;
    if (dAC <= dBD) {
      this.addTri(a, b, c, matIdx);
      this.addTri(a, c, d, matIdx);
    } else {
      this.addTri(a, b, d, matIdx);
      this.addTri(b, c, d, matIdx);
    }
  }

  /**
   * Lofts two rings of identical length. Supports both closed N-rings and (N+1) seam-duplicated rings.
   */
  loftRings(
    lower: number[],
    upper: number[],
    matIdxFn?: (segIdx: number) => number,
    isOpenSeam = false
  ) {
    const n = lower.length;
    if (upper.length !== n) {
      throw new Error(`Ring length mismatch: ${n} vs ${upper.length}`);
    }
    const limit = isOpenSeam ? n - 1 : n;
    for (let i = 0; i < limit; i++) {
      const next = isOpenSeam ? i + 1 : (i + 1) % n;
      const matIdx = matIdxFn ? matIdxFn(i) : 0;
      this.addQuad(lower[i], lower[next], upper[next], upper[i], matIdx);
    }
  }

  linkSeamPair(a: number, b: number) {
    this.seamPeers.set(a, b);
    this.seamPeers.set(b, a);
  }
}

function finalizeSkinnedData(
  b: SculptedMeshBuilder,
  gender: BareboneGender
): SkinnedMeshPartData {
  const p = getBareboneProportions(gender);
  const joints = getBareboneJointWorldPositions(gender);
  const isFemale = gender === 'female';
  const armpitY = p.clavicleY - 0.135;
  const clavicleY = p.clavicleY + 0.005;

  // Concatenate triangles grouped by materialIndex in ascending order
  const sortedMats = Array.from(b.trisByMat.keys()).sort((a, c) => a - c);
  const allTris: number[] = [];
  const groups: { start: number; count: number; materialIndex: number }[] = [];
  for (const mIdx of sortedMats) {
    const tris = b.trisByMat.get(mIdx)!;
    if (tris.length === 0) continue;
    groups.push({ start: allTris.length, count: tris.length, materialIndex: mIdx });
    for (let i = 0; i < tris.length; i++) allTris.push(tris[i]);
  }

  // Compact unused vertices
  const rawVerts = b.coords.length / 3;
  const used = new Uint8Array(rawVerts);
  for (let i = 0; i < allTris.length; i++) used[allTris[i]] = 1;

  const remap = new Int32Array(rawVerts).fill(-1);
  const compactCoords: number[] = [];
  const compactUvs: number[] = [];
  const compactRegions: BareboneRegionTag[] = [];
  const compactHints: ([BareboneBoneName, number][] | undefined)[] = [];
  let vCount = 0;
  for (let i = 0; i < rawVerts; i++) {
    if (!used[i]) continue;
    remap[i] = vCount++;
    compactCoords.push(b.coords[i * 3], b.coords[i * 3 + 1], b.coords[i * 3 + 2]);
    compactUvs.push(b.uvs[i * 2], b.uvs[i * 2 + 1]);
    compactRegions.push(b.regions[i]);
    compactHints.push(b.weightOverrides.get(i));
  }

  const indices = new Uint32Array(allTris.length);
  for (let i = 0; i < allTris.length; i++) indices[i] = remap[allTris[i]];

  const positions = new Float32Array(compactCoords);
  const uvs = new Float32Array(compactUvs);
  const normals = new Float32Array(positions.length);

  // Area-weighted smooth vertex normals
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t];
    const ib = indices[t + 1];
    const ic = indices[t + 2];
    const ax = positions[ia * 3];
    const ay = positions[ia * 3 + 1];
    const az = positions[ia * 3 + 2];
    const e1x = positions[ib * 3] - ax;
    const e1y = positions[ib * 3 + 1] - ay;
    const e1z = positions[ib * 3 + 2] - az;
    const e2x = positions[ic * 3] - ax;
    const e2y = positions[ic * 3 + 1] - ay;
    const e2z = positions[ic * 3 + 2] - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[ia * 3] += nx;
    normals[ia * 3 + 1] += ny;
    normals[ia * 3 + 2] += nz;
    normals[ib * 3] += nx;
    normals[ib * 3 + 1] += ny;
    normals[ib * 3 + 2] += nz;
    normals[ic * 3] += nx;
    normals[ic * 3 + 1] += ny;
    normals[ic * 3 + 2] += nz;
  }

  // Average normals across seam-paired vertices so UV seams show zero lighting crease
  for (const [rawA, rawB] of b.seamPeers.entries()) {
    if (rawA >= rawB) continue;
    const ia = remap[rawA];
    const ib = remap[rawB];
    if (ia < 0 || ib < 0) continue;
    const sx = normals[ia * 3] + normals[ib * 3];
    const sy = normals[ia * 3 + 1] + normals[ib * 3 + 1];
    const sz = normals[ia * 3 + 2] + normals[ib * 3 + 2];
    normals[ia * 3] = normals[ib * 3] = sx;
    normals[ia * 3 + 1] = normals[ib * 3 + 1] = sy;
    normals[ia * 3 + 2] = normals[ib * 3 + 2] = sz;
  }

  for (let i = 0; i < vCount; i++) {
    const o = i * 3;
    const len = Math.hypot(normals[o], normals[o + 1], normals[o + 2]) || 1;
    normals[o] /= len;
    normals[o + 1] /= len;
    normals[o + 2] /= len;
  }

  // Synchronized 29-bone Smoothstep Skin Weights matching BareboneSkinnedRig
  const skinIndices = new Uint16Array(vCount * 4);
  const skinWeights = new Float32Array(vCount * 4);

  const jVec = (name: BareboneBoneName): Vec3 => {
    const pt = joints[name];
    return { x: pt[0], y: pt[1], z: pt[2] };
  };
  const jHips = jVec('Hips');
  const jSpine = jVec('Spine');
  const jSpine1 = jVec('Spine_01');
  const jSpine2 = jVec('Spine_02');
  const jNeck = jVec('Neck');
  const jHead = jVec('Head');

  const assignWeights = (vIdx: number, pairs: [BareboneBoneName, number][]) => {
    const filtered = pairs
      .filter(([, w]) => w > 1e-5)
      .sort((a, c) => c[1] - a[1])
      .slice(0, 4);
    if (filtered.length === 0) filtered.push(['Hips', 1.0]);
    let sum = 0;
    for (const [, w] of filtered) sum += w;
    const inv = sum > 0 ? 1 / sum : 1;
    const base = vIdx * 4;
    for (let k = 0; k < 4; k++) {
      if (k < filtered.length) {
        skinIndices[base + k] = BONE_INDEX_MAP[filtered[k][0]];
        skinWeights[base + k] = filtered[k][1] * inv;
      } else {
        skinIndices[base + k] = 0;
        skinWeights[base + k] = 0;
      }
    }
  };

  for (let i = 0; i < vCount; i++) {
    const hint = compactHints[i];
    if (hint) {
      assignWeights(i, hint);
      continue;
    }
    const px = positions[i * 3];
    const py = positions[i * 3 + 1];
    const pz = positions[i * 3 + 2];
    const reg = compactRegions[i];

    if (reg === 'central') {
      const sideSign = px >= 0 ? 1 : -1;
      const absX = Math.abs(px);
      const isShoulderBand =
        py >= armpitY - 0.025 && py <= clavicleY + 0.03 && absX > p.chestWidth * 0.65;
      const shBone: BareboneBoneName = sideSign > 0 ? 'Left_Shoulder' : 'Right_Shoulder';
      const uaBone: BareboneBoneName = sideSign > 0 ? 'Left_UpperArm' : 'Right_UpperArm';

      if (py < jSpine.y - 0.02) {
        const wSpine = smoothstep(jHips.y - 0.03, jSpine.y + 0.03, py);
        const hipProxL = px > 0.02 ? smoothstep(p.hipY - 0.03, p.hipY - 0.1, py) * 0.28 : 0;
        const hipProxR = px < -0.02 ? smoothstep(p.hipY - 0.03, p.hipY - 0.1, py) * 0.28 : 0;
        assignWeights(i, [
          ['Hips', Math.max(0.05, 1 - wSpine - hipProxL - hipProxR)],
          ['Spine', wSpine],
          ['Left_Thigh', hipProxL],
          ['Right_Thigh', hipProxR],
        ]);
      } else if (py < jSpine1.y) {
        const t = smoothstep(jSpine.y - 0.05, jSpine1.y + 0.04, py);
        assignWeights(i, [
          ['Spine', 1 - t],
          ['Spine_01', t],
        ]);
      } else if (py < jSpine2.y) {
        const t = smoothstep(jSpine1.y - 0.05, jSpine2.y + 0.04, py);
        const armBlend = isShoulderBand
          ? smoothstep(p.chestWidth * 0.65, p.shoulderHalfWidth * 0.92, absX) * 0.42
          : 0;
        assignWeights(i, [
          ['Spine_01', (1 - t) * (1 - armBlend)],
          ['Spine_02', t * (1 - armBlend)],
          [shBone, armBlend * 0.58],
          [uaBone, armBlend * 0.42],
        ]);
      } else if (py < jNeck.y - 0.02) {
        const tNeck = smoothstep(jSpine2.y + 0.03, jNeck.y + 0.01, py);
        const armBlend = isShoulderBand
          ? smoothstep(p.chestWidth * 0.56, p.shoulderHalfWidth * 0.88, absX) * 0.52 * (1 - tNeck)
          : 0;
        assignWeights(i, [
          ['Spine_02', Math.max(0.05, (1 - tNeck) * (1 - armBlend))],
          ['Neck', tNeck],
          [shBone, armBlend * 0.6],
          [uaBone, armBlend * 0.4],
        ]);
      } else if (py < jHead.y + 0.015) {
        const tHead = smoothstep(jNeck.y - 0.02, jHead.y + 0.02, py);
        assignWeights(i, [
          ['Neck', 1 - tHead],
          ['Head', tHead],
        ]);
      } else {
        assignWeights(i, [['Head', 1.0]]);
      }
    } else if (reg === 'left_arm' || reg === 'right_arm') {
      const isLeft = reg === 'left_arm';
      const bS2: BareboneBoneName = 'Spine_02';
      const bSh: BareboneBoneName = isLeft ? 'Left_Shoulder' : 'Right_Shoulder';
      const bUA: BareboneBoneName = isLeft ? 'Left_UpperArm' : 'Right_UpperArm';
      const bFA: BareboneBoneName = isLeft ? 'Left_Forearm' : 'Right_Forearm';
      const bHa: BareboneBoneName = isLeft ? 'Left_Hand' : 'Right_Hand';

      const jS = jVec(bSh);
      const jU = jVec(bUA);
      const jF = jVec(bFA);
      const jH = jVec(bHa);
      const jG = jVec(isLeft ? 'Left_Fingers' : 'Right_Fingers');

      const totalArmDist = Math.hypot(jG.x - jS.x, jG.y - jS.y, jG.z - jS.z) || 1;
      const axisX = (jG.x - jS.x) / totalArmDist;
      const axisY = (jG.y - jS.y) / totalArmDist;
      const axisZ = (jG.z - jS.z) / totalArmDist;
      const sProj = (px - jS.x) * axisX + (py - jS.y) * axisY + (pz - jS.z) * axisZ;

      const sU = (jU.x - jS.x) * axisX + (jU.y - jS.y) * axisY + (jU.z - jS.z) * axisZ;
      const sF = (jF.x - jS.x) * axisX + (jF.y - jS.y) * axisY + (jF.z - jS.z) * axisZ;
      const sH = (jH.x - jS.x) * axisX + (jH.y - jS.y) * axisY + (jH.z - jS.z) * axisZ;

      if (sProj < sU - 0.02) {
        const tUA = smoothstep(sU - 0.08, sU + 0.02, sProj);
        const tS2 = smoothstep(sU - 0.03, sU - 0.12, sProj) * 0.32;
        assignWeights(i, [
          [bS2, tS2],
          [bSh, Math.max(0.05, 1 - tUA - tS2)],
          [bUA, tUA],
        ]);
      } else if (sProj < sF - 0.045) {
        const tUA = smoothstep(sU - 0.05, sU + 0.05, sProj);
        assignWeights(i, [
          [bSh, 1 - tUA],
          [bUA, tUA],
        ]);
      } else if (sProj < sF + 0.045) {
        const tFA = smoothstep(sF - 0.045, sF + 0.045, sProj);
        assignWeights(i, [
          [bUA, 1 - tFA],
          [bFA, tFA],
        ]);
      } else if (sProj < sH - 0.03) {
        const tFA = smoothstep(sF - 0.04, sF + 0.04, sProj);
        assignWeights(i, [
          [bUA, 1 - tFA],
          [bFA, tFA],
        ]);
      } else {
        const tHand = smoothstep(sH - 0.035, sH + 0.035, sProj);
        assignWeights(i, [
          [bFA, 1 - tHand],
          [bHa, tHand],
        ]);
      }
    } else {
      const isLeft = reg === 'left_leg';
      const bTh: BareboneBoneName = isLeft ? 'Left_Thigh' : 'Right_Thigh';
      const bKn: BareboneBoneName = isLeft ? 'Left_Knee' : 'Right_Knee';
      const bCa: BareboneBoneName = isLeft ? 'Left_Calf' : 'Right_Calf';
      const bAn: BareboneBoneName = isLeft ? 'Left_Ankle' : 'Right_Ankle';

      const yHip = joints[bTh][1];
      const yKnee = joints[bKn][1];
      const yCalf = joints[bCa][1];
      const yAnkle = joints[bAn][1];

      if (py > yKnee + 0.065) {
        const tThigh = smoothstep(yHip + 0.02, yHip - 0.08, py);
        assignWeights(i, [
          ['Hips', 1 - tThigh],
          [bTh, tThigh],
        ]);
      } else if (py > yKnee - 0.065) {
        if (py >= yKnee) {
          const tKn = smoothstep(yKnee + 0.065, yKnee, py);
          assignWeights(i, [
            [bTh, 1 - tKn],
            [bKn, tKn],
          ]);
        } else {
          const tCa = smoothstep(yKnee, yKnee - 0.065, py);
          assignWeights(i, [
            [bKn, 1 - tCa],
            [bCa, tCa],
          ]);
        }
      } else {
        const tAnk = smoothstep(yCalf - 0.02, yAnkle + 0.02, py);
        assignWeights(i, [
          [bCa, 1 - tAnk],
          [bAn, tAnk],
        ]);
      }
    }
    void isFemale;
  }

  return {
    positions,
    normals,
    uvs,
    skinIndices,
    skinWeights,
    indices,
    groups,
    vertexCount: vCount,
    triangleCount: indices.length / 3,
  };
}

function finalizeStaticData(b: SculptedMeshBuilder): StaticMeshPartData {
  const sortedMats = Array.from(b.trisByMat.keys()).sort((a, c) => a - c);
  const allTris: number[] = [];
  const groups: { start: number; count: number; materialIndex: number }[] = [];
  for (const mIdx of sortedMats) {
    const tris = b.trisByMat.get(mIdx)!;
    if (tris.length === 0) continue;
    groups.push({ start: allTris.length, count: tris.length, materialIndex: mIdx });
    for (let i = 0; i < tris.length; i++) allTris.push(tris[i]);
  }

  const vCount = b.coords.length / 3;
  const positions = new Float32Array(b.coords);
  const uvs = new Float32Array(b.uvs);
  const indices = new Uint32Array(allTris);
  const normals = new Float32Array(positions.length);

  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t];
    const ib = indices[t + 1];
    const ic = indices[t + 2];
    const ax = positions[ia * 3];
    const ay = positions[ia * 3 + 1];
    const az = positions[ia * 3 + 2];
    const e1x = positions[ib * 3] - ax;
    const e1y = positions[ib * 3 + 1] - ay;
    const e1z = positions[ib * 3 + 2] - az;
    const e2x = positions[ic * 3] - ax;
    const e2y = positions[ic * 3 + 1] - ay;
    const e2z = positions[ic * 3 + 2] - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[ia * 3] += nx;
    normals[ia * 3 + 1] += ny;
    normals[ia * 3 + 2] += nz;
    normals[ib * 3] += nx;
    normals[ib * 3 + 1] += ny;
    normals[ib * 3 + 2] += nz;
    normals[ic * 3] += nx;
    normals[ic * 3 + 1] += ny;
    normals[ic * 3 + 2] += nz;
  }

  for (const [rawA, rawB] of b.seamPeers.entries()) {
    if (rawA >= rawB) continue;
    const sx = normals[rawA * 3] + normals[rawB * 3];
    const sy = normals[rawA * 3 + 1] + normals[rawB * 3 + 1];
    const sz = normals[rawA * 3 + 2] + normals[rawB * 3 + 2];
    normals[rawA * 3] = normals[rawB * 3] = sx;
    normals[rawA * 3 + 1] = normals[rawB * 3 + 1] = sy;
    normals[rawA * 3 + 2] = normals[rawB * 3 + 2] = sz;
  }

  for (let i = 0; i < vCount; i++) {
    const o = i * 3;
    const len = Math.hypot(normals[o], normals[o + 1], normals[o + 2]) || 1;
    normals[o] /= len;
    normals[o + 1] /= len;
    normals[o + 2] /= len;
  }

  return { positions, normals, uvs, indices, groups };
}

export function buildGeometryFromSkinnedData(data: SkinnedMeshPartData): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(data.positions.slice(), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(data.normals.slice(), 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(data.uvs.slice(), 2));
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(data.skinIndices.slice(), 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(data.skinWeights.slice(), 4));
  geo.setIndex(new THREE.BufferAttribute(data.indices.slice(), 1));
  for (const g of data.groups) {
    geo.addGroup(g.start, g.count, g.materialIndex);
  }
  return geo;
}

export function buildGeometryFromStaticData(data: StaticMeshPartData): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(data.positions.slice(), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(data.normals.slice(), 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(data.uvs.slice(), 2));
  geo.setIndex(new THREE.BufferAttribute(data.indices.slice(), 1));
  for (const g of data.groups) {
    geo.addGroup(g.start, g.count, g.materialIndex);
  }
  return geo;
}

// ============================================================================
// 1. FULL-BODY UPPER OUTFIT: NECK-TO-WAIST TACTICAL SHIRT / JACKET + FULL SLEEVES
// Material indices:
//   0 = Primary Tactical Fabric
//   1 = Secondary Sleeve / Yoke Contrast (e.g. Kevlar yoke or Shadow Strike silver sleeve)
//   2 = Seam / Placket / Trim (synthetic leather or accent piping)
//   3 = Molded Rubber Elbow Pad
//   4 = Matte Metal Elbow Cap / Collar Hardware
// ============================================================================
function makeJacketRing(
  b: SculptedMeshBuilder,
  y: number,
  rx: number,
  rzFront: number,
  rzBack: number,
  zOffset: number,
  vCoord: number,
  sculptFn?: (idx16: number, pos: Vec3) => Vec3
): number[] {
  const ring: number[] = [];
  for (let i = 0; i < 16; i++) {
    const theta = (i / 16) * Math.PI * 2;
    const sx = Math.sin(theta);
    const cz = Math.cos(theta);
    const rz = cz >= 0 ? rzFront : rzBack;
    const sqX = Math.sign(sx) * Math.pow(Math.abs(sx), 0.91);
    const sqZ = Math.sign(cz) * Math.pow(Math.abs(cz), 0.89);
    let pos: Vec3 = {
      x: sqX * rx,
      y,
      z: zOffset + sqZ * rz,
    };
    if (sculptFn) pos = sculptFn(i, pos);
    if (i === 0 || i === 8) pos.x = 0;
    // Remap u so seam edge doesn't create harsh stripe down front:
    // keep u symmetric (0 at back i=8, 0.5 at front i=0) for mirrored chest weave!
    const u = i <= 8 ? 0.5 + (i / 16) : (i - 8) / 16;
    ring.push(b.addVertex(pos.x, pos.y, pos.z, u, vCoord, 'central'));
  }
  return ring;
}

function mirrorSkinnedArmSubmeshAcrossX(
  b: SculptedMeshBuilder,
  leftSocket: number[],
  rightSocket: number[],
  leftTris: [number, number, number, number][],
  rightRegion: BareboneRegionTag,
  matRemap?: (m: number) => number
) {
  const vMap = new Map<number, number>();
  for (let i = 0; i < leftSocket.length; i++) vMap.set(leftSocket[i], rightSocket[i]);
  const mapV = (vIdx: number): number => {
    const found = vMap.get(vIdx);
    if (found !== undefined) return found;
    const pos = b.getPos(vIdx);
    const u = b.uvs[vIdx * 2];
    const v = b.uvs[vIdx * 2 + 1];
    const mirrored = b.addVertex(-pos.x, pos.y, pos.z, u, v, rightRegion);
    vMap.set(vIdx, mirrored);
    return mirrored;
  };
  for (const [ta, tb, tc, mIdx] of leftTris) {
    const ma = mapV(ta);
    const mb = mapV(tb);
    const mc = mapV(tc);
    b.addTri(ma, mc, mb, matRemap ? matRemap(mIdx) : mIdx);
  }
}

export function buildSkinnedTopData(
  gender: BareboneGender,
  style: TopOutfitStyle
): SkinnedMeshPartData {
  const p = getBareboneProportions(gender);
  const joints = getBareboneJointWorldPositions(gender);
  const b = new SculptedMeshBuilder();
  const isFemale = gender === 'female';
  const c = style === 'shadow_jacket' ? 0.0175 : 0.0155; // clean fabric clearance over skin

  // Bottom hem tucked cleanly beneath belt/waistband so zero stomach can ever expose
  const rHemInner = makeJacketRing(
    b,
    p.hipY - 0.016,
    p.pelvisWidth * 1.0 + 0.004,
    p.pelvisDepth * 0.92 + 0.004,
    p.pelvisDepth * 1.05 + 0.004,
    -0.004,
    0.04
  );
  const rHem = makeJacketRing(
    b,
    p.hipY - 0.012,
    p.pelvisWidth * 1.02 + c,
    p.pelvisDepth * 0.94 + c,
    p.pelvisDepth * 1.08 + c,
    -0.004,
    0.08,
    (i, pos) => {
      if (i >= 6 && i <= 10) pos.z -= isFemale ? 0.022 : 0.014;
      return pos;
    }
  );
  const rPelvisTop = makeJacketRing(
    b,
    p.hipY + 0.082,
    p.pelvisWidth * 0.94 + c,
    p.pelvisDepth * 0.9 + c,
    p.pelvisDepth * 0.94 + c,
    0.0,
    0.18,
    (i, pos) => {
      // Subtle cloth tuck fold
      const fold = Math.sin(i * Math.PI * 0.75) * 0.0022;
      pos.z += fold;
      return pos;
    }
  );
  const rWaist = makeJacketRing(
    b,
    p.hipY + 0.19,
    p.waistWidth + c,
    p.waistDepth * 0.96 + c,
    p.waistDepth * 0.98 + c,
    0.002,
    0.29,
    (i, pos) => {
      if (i === 8) pos.z += 0.012;
      if (i === 0) pos.z += 0.008; // center placket ridge
      // Ergonomic oblique fabric crease waves
      if (i === 2 || i === 14 || i === 6 || i === 10) pos.x *= 1.025;
      return pos;
    }
  );
  const rRibsLow = makeJacketRing(
    b,
    p.hipY + 0.275,
    (p.waistWidth + p.chestWidth) * 0.46 + c,
    p.waistDepth * 1.05 + c,
    p.chestDepth * 0.91 + c,
    0.005,
    0.38,
    (i, pos) => {
      if (i === 8) pos.z += 0.008;
      if (i === 0) pos.z += 0.005;
      return pos;
    }
  );
  const rRibsMid = makeJacketRing(
    b,
    p.hipY + 0.345,
    p.waistWidth * 0.32 + p.chestWidth * 0.68 + c,
    p.chestDepth * 0.99 + c,
    p.chestDepth * 0.96 + c,
    0.006,
    0.46,
    (i, pos) => {
      if (i === 8) pos.z += 0.008;
      if (i === 0) pos.z += 0.004;
      return pos;
    }
  );

  const armpitY = p.clavicleY - 0.135;
  const chestMidY = p.clavicleY - 0.088;
  const chestUpperY = p.clavicleY - 0.04;
  const clavicleY = p.clavicleY + 0.006;

  const rArmpit = makeJacketRing(
    b,
    armpitY,
    p.chestWidth * 0.89 + c,
    p.chestDepth * 1.02 + p.bustProjection * 0.55 + c,
    p.chestDepth * 0.98 + c,
    0.006,
    0.55,
    (i, pos) => {
      if (i === 1 || i === 15) pos.z += p.bustProjection * 0.74;
      if (i === 2 || i === 14) pos.z += p.bustProjection * 0.48;
      if (i === 0) pos.z += isFemale ? 0.006 : 0.015;
      if (i === 8) pos.z += 0.006;
      return pos;
    }
  );
  const rChestMid = makeJacketRing(
    b,
    chestMidY,
    p.chestWidth * 0.96 + c,
    p.chestDepth * 1.02 + p.bustProjection * 0.78 + c,
    p.chestDepth * 1.0 + c,
    0.004,
    0.64,
    (i, pos) => {
      if (i === 1 || i === 15) pos.z += p.bustProjection * 1.04;
      if (i === 2 || i === 14) pos.z += p.bustProjection * 0.65;
      if (i === 0) pos.z += isFemale ? 0.004 : 0.017;
      if (i === 7 || i === 9) pos.z -= 0.01;
      if (i === 8) pos.z += 0.008;
      return pos;
    }
  );
  const rChestUpper = makeJacketRing(
    b,
    chestUpperY,
    p.shoulderHalfWidth * 0.92 + c,
    p.chestDepth * 0.91 + c,
    p.chestDepth * 0.93 + c,
    0.002,
    0.74,
    (i, pos) => {
      if (i === 1 || i === 15) pos.z += p.bustProjection * 0.44;
      if (i === 7 || i === 9) pos.z -= 0.008;
      if (i === 8) pos.z += 0.006;
      return pos;
    }
  );
  const rClavicle = makeJacketRing(
    b,
    clavicleY,
    p.shoulderHalfWidth * 0.73 + c,
    p.chestDepth * 0.69 + c,
    p.chestDepth * 0.75 + c,
    0.0,
    0.84,
    (i, pos) => {
      if (i === 1 || i === 15) pos.z += 0.012;
      if (i === 4 || i === 12) pos.y -= 0.012;
      if (i >= 6 && i <= 10) pos.y += 0.012;
      return pos;
    }
  );

  // Tailored Stand Collar enclosing neck base cleanly (zero exposed chest/clavicle!)
  const neckRx = isFemale ? 0.048 : 0.056;
  const neckRz = isFemale ? 0.051 : 0.058;
  const collarH = style === 'shadow_jacket' ? 0.058 : 0.042;
  const rCollarBase = makeJacketRing(
    b,
    p.neckY - 0.006,
    neckRx * 1.18 + 0.014,
    neckRz * 1.08 + 0.014,
    neckRz * 1.18 + 0.014,
    -0.004,
    0.90
  );
  const rCollarTop = makeJacketRing(
    b,
    p.neckY + collarH,
    neckRx * 1.14 + 0.015,
    neckRz * 1.05 + 0.015,
    neckRz * 1.14 + 0.015,
    -0.003,
    0.96,
    (i, pos) => {
      // Slight front tactical zipper notch
      if (i === 0) pos.y -= 0.012;
      if (i === 1 || i === 15) pos.y -= 0.006;
      return pos;
    }
  );
  const rCollarInner = makeJacketRing(
    b,
    p.neckY + collarH - 0.012,
    neckRx * 1.02 + 0.003,
    neckRz * 1.01 + 0.003,
    neckRz * 1.04 + 0.003,
    -0.003,
    0.99,
    (i, pos) => {
      if (i === 0) pos.y -= 0.01;
      return pos;
    }
  );

  // Loft bottom hem inward return + full torso rings
  b.loftRings(rHemInner, rHem, () => 2);
  const placketMatFn = (segIdx: number) => (segIdx === 0 || segIdx === 15 ? 2 : 0);
  b.loftRings(rHem, rPelvisTop, placketMatFn);
  b.loftRings(rPelvisTop, rWaist, placketMatFn);
  b.loftRings(rWaist, rRibsLow, placketMatFn);
  b.loftRings(rRibsLow, rRibsMid, placketMatFn);
  b.loftRings(rRibsMid, rArmpit, placketMatFn);

  // Upper chest / shoulder yoke (material 1 on upper shoulder yoke for realistic two-tone tactical shirt!)
  const torsoShoulderRings = [rArmpit, rChestMid, rChestUpper, rClavicle];
  for (let r = 0; r < torsoShoulderRings.length - 1; r++) {
    const low = torsoShoulderRings[r];
    const high = torsoShoulderRings[r + 1];
    for (let i = 0; i < 16; i++) {
      if (i === 3 || i === 4) continue;
      if (i === 11 || i === 12) continue;
      const next = (i + 1) % 16;
      const matIdx =
        i === 0 || i === 15
          ? 2 // front placket/zipper trim
          : r >= 2
          ? 1 // upper shoulder yoke Kevlar reinforcement
          : 0;
      b.addQuad(low[i], low[next], high[next], high[i], matIdx);
    }
  }

  // Collar loft (yoke -> outer collar -> inner collar return so rim is solid)
  b.loftRings(rClavicle, rCollarBase, (seg) => (seg === 0 || seg === 15 ? 2 : 1));
  b.loftRings(rCollarBase, rCollarTop, (seg) => (seg === 0 || seg === 15 ? 2 : style === 'shadow_jacket' ? 2 : 1));
  b.loftRings(rCollarTop, rCollarInner, () => 2);

  // =========================================================================
  // FULL-LENGTH SLEEVES (Armhole Socket -> Elbow -> Wrist Cuff, zero skin gap)
  // =========================================================================
  const leftShoulderSocket = [
    rArmpit[5],
    rArmpit[4],
    rArmpit[3],
    rChestMid[3],
    rChestUpper[3],
    rClavicle[3],
    rClavicle[4],
    rClavicle[5],
    rChestUpper[5],
    rChestMid[5],
  ];
  const rightShoulderSocket = [
    rArmpit[11],
    rArmpit[12],
    rArmpit[13],
    rChestMid[13],
    rChestUpper[13],
    rClavicle[13],
    rClavicle[12],
    rClavicle[11],
    rChestUpper[11],
    rChestMid[11],
  ];

  const leftSleeveTris: [number, number, number, number][] = [];
  const recLeftSleeve = (ta: number, tb: number, tc: number, mIdx = 0) => {
    if (ta === tb || tb === tc || tc === ta) return;
    b.addTri(ta, tb, tc, mIdx);
    leftSleeveTris.push([ta, tb, tc, mIdx]);
  };
  const loftLeftSleeve = (low: number[], high: number[], matIdxFn?: (i: number) => number) => {
    const n = low.length;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const m = matIdxFn ? matIdxFn(i) : 0;
      recLeftSleeve(low[i], low[next], high[next], m);
      recLeftSleeve(low[i], high[next], high[i], m);
    }
  };

  {
    const shPos = joints.Left_UpperArm;
    const elPos = joints.Left_Forearm;
    const wrPos = joints.Left_Hand;
    const armAxis = new THREE.Vector3(
      wrPos[0] - shPos[0],
      wrPos[1] - shPos[1],
      wrPos[2] - shPos[2]
    ).normalize();
    const frontVec = new THREE.Vector3(0, 0, 1);
    const upVec = new THREE.Vector3().crossVectors(frontVec, armAxis).normalize();
    if (upVec.y < 0) upVec.negate();
    const realFront = new THREE.Vector3().crossVectors(armAxis, upVec).normalize();
    if (realFront.z < 0) realFront.negate();

    const socketAngles = leftShoulderSocket.map((vi) => {
      const vp = b.getPos(vi);
      const dx = vp.x - shPos[0];
      const dy = vp.y - shPos[1];
      const dz = vp.z - shPos[2];
      return Math.atan2(
        dx * upVec.x + dy * upVec.y + dz * upVec.z,
        dx * realFront.x + dy * realFront.y + dz * realFront.z
      );
    });

    const uniformAngles: number[] = [];
    for (let i = 0; i < 10; i++) {
      uniformAngles.push(-Math.PI * 0.75 + (i / 10) * Math.PI * 2);
    }
    const blendAngles = (alpha: number) =>
      socketAngles.map((sa, idx) => {
        let diff = uniformAngles[idx] - sa;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        return sa + diff * alpha;
      });

    const makeSleeveRing = (
      cx: number,
      cy: number,
      cz: number,
      rFront: number,
      rUp: number,
      vCoord: number,
      customAngles?: number[],
      foldFn?: (i: number, a: number) => number
    ): number[] => {
      const angs = customAngles || uniformAngles;
      const ring: number[] = [];
      for (let i = 0; i < 10; i++) {
        const a = angs[i];
        const extra = foldFn ? foldFn(i, a) : 0;
        const cf = Math.cos(a) * (rFront + extra);
        const cu = Math.sin(a) * (rUp + extra);
        // Symmetric UV 0 -> 1 -> 0 avoids backwards wrap stripe on the last strip!
        const u = i <= 5 ? i / 5 : (10 - i) / 5;
        ring.push(
          b.addVertex(
            cx + realFront.x * cf + upVec.x * cu,
            cy + realFront.y * cf + upVec.y * cu,
            cz + realFront.z * cf + upVec.z * cu,
            u,
            vCoord,
            'left_arm'
          )
        );
      }
      return ring;
    };

    const lerpPt = (
      a: readonly [number, number, number],
      e: readonly [number, number, number],
      t: number
    ) => [a[0] + (e[0] - a[0]) * t, a[1] + (e[1] - a[1]) * t, a[2] + (e[2] - a[2]) * t] as const;

    const armScale = isFemale ? 0.88 : 1.0;
    const sc = 0.0145; // Sleeve radial clearance above skin
    const pDelt = lerpPt(shPos, elPos, 0.14);
    const pBicepUp = lerpPt(shPos, elPos, 0.4);
    const pBicepLow = lerpPt(shPos, elPos, 0.72);
    const pElbow = elPos;
    const pForeUp = lerpPt(elPos, wrPos, 0.25);
    const pForeMid = lerpPt(elPos, wrPos, 0.54);
    const pForeLow = lerpPt(elPos, wrPos, 0.81);
    const pWristCuff = lerpPt(elPos, wrPos, 0.99);
    const pWristInner = lerpPt(elPos, wrPos, 0.96);

    const rDelt = makeSleeveRing(
      pDelt[0],
      pDelt[1],
      pDelt[2],
      0.056 * armScale + sc + 0.003,
      0.064 * armScale + sc + 0.003,
      0.1,
      blendAngles(0.55)
    );
    const rBicepUp = makeSleeveRing(
      pBicepUp[0],
      pBicepUp[1],
      pBicepUp[2],
      0.048 * armScale + sc,
      0.051 * armScale + sc,
      0.22
    );
    const rBicepLow = makeSleeveRing(
      pBicepLow[0],
      pBicepLow[1],
      pBicepLow[2],
      0.045 * armScale + sc + 0.002,
      0.047 * armScale + sc + 0.002,
      0.34,
      undefined,
      (i) => (i % 2 === 0 ? 0.0025 : -0.001) // fabric elbow crease ripple
    );
    const rElbow = makeSleeveRing(
      pElbow[0],
      pElbow[1],
      pElbow[2],
      0.042 * armScale + sc + 0.004,
      0.043 * armScale + sc + 0.004,
      0.46
    );
    const rForeUp = makeSleeveRing(
      pForeUp[0],
      pForeUp[1],
      pForeUp[2],
      0.046 * armScale + sc,
      0.047 * armScale + sc,
      0.58
    );
    const rForeMid = makeSleeveRing(
      pForeMid[0],
      pForeMid[1],
      pForeMid[2],
      0.04 * armScale + sc * 0.92,
      0.041 * armScale + sc * 0.92,
      0.7
    );
    const rForeLow = makeSleeveRing(
      pForeLow[0],
      pForeLow[1],
      pForeLow[2],
      0.032 * armScale + sc * 0.95,
      0.033 * armScale + sc * 0.95,
      0.83,
      undefined,
      (i) => (i % 2 === 0 ? 0.002 : 0) // gather just above wrist cuff
    );
    const rWristCuff = makeSleeveRing(
      pWristCuff[0],
      pWristCuff[1],
      pWristCuff[2],
      0.029 * armScale + sc * 0.86,
      0.026 * armScale + sc * 0.86,
      0.94
    );
    const rWristInner = makeSleeveRing(
      pWristInner[0],
      pWristInner[1],
      pWristInner[2],
      0.029 * armScale + 0.002,
      0.026 * armScale + 0.002,
      0.99
    );

    loftLeftSleeve(rDelt, leftShoulderSocket, () => 1);
    loftLeftSleeve(rBicepUp, rDelt);
    loftLeftSleeve(rBicepLow, rBicepUp);
    loftLeftSleeve(rElbow, rBicepLow);
    loftLeftSleeve(rForeUp, rElbow);
    loftLeftSleeve(rForeMid, rForeUp);
    loftLeftSleeve(rForeLow, rForeMid);
    loftLeftSleeve(rWristCuff, rForeLow, () => 2); // tailored cuff trim
    loftLeftSleeve(rWristInner, rWristCuff, () => 2);

    // Sculpted Molded Rubber + Matte Metal Elbow Guard integrated on back-outer elbow
    const elbowOutDir = new THREE.Vector3()
      .addScaledVector(realFront, -0.78)
      .addScaledVector(upVec, 0.25)
      .normalize();
    const elbowLatDir = new THREE.Vector3().crossVectors(armAxis, elbowOutDir).normalize();
    const eCenter = new THREE.Vector3(
      elPos[0] + armAxis.x * 0.015,
      elPos[1] + armAxis.y * 0.015,
      elPos[2] + armAxis.z * 0.015
    ).addScaledVector(elbowOutDir, 0.044 * armScale + sc + 0.006);

    const padBase: number[] = [];
    const padMid: number[] = [];
    const padRim: number[] = [];
    const padMatSegs = 8;
    for (let i = 0; i < padMatSegs; i++) {
      const ang = (i / padMatSegs) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const bx =
        eCenter.x +
        elbowLatDir.x * ca * 0.036 +
        armAxis.x * sa * 0.046 -
        elbowOutDir.x * 0.009;
      const by =
        eCenter.y +
        elbowLatDir.y * ca * 0.036 +
        armAxis.y * sa * 0.046 -
        elbowOutDir.y * 0.009;
      const bz =
        eCenter.z +
        elbowLatDir.z * ca * 0.036 +
        armAxis.z * sa * 0.046 -
        elbowOutDir.z * 0.009;
      padBase.push(b.addVertex(bx, by, bz, i / padMatSegs, 0.1, 'left_arm'));

      const mx =
        eCenter.x +
        elbowLatDir.x * ca * 0.03 +
        armAxis.x * sa * 0.038 +
        elbowOutDir.x * 0.006;
      const my =
        eCenter.y +
        elbowLatDir.y * ca * 0.03 +
        armAxis.y * sa * 0.038 +
        elbowOutDir.y * 0.006;
      const mz =
        eCenter.z +
        elbowLatDir.z * ca * 0.03 +
        armAxis.z * sa * 0.038 +
        elbowOutDir.z * 0.006;
      padMid.push(b.addVertex(mx, my, mz, i / padMatSegs, 0.5, 'left_arm'));

      const rx =
        eCenter.x +
        elbowLatDir.x * ca * 0.018 +
        armAxis.x * sa * 0.024 +
        elbowOutDir.x * 0.011;
      const ry =
        eCenter.y +
        elbowLatDir.y * ca * 0.018 +
        armAxis.y * sa * 0.024 +
        elbowOutDir.y * 0.011;
      const rz =
        eCenter.z +
        elbowLatDir.z * ca * 0.018 +
        armAxis.z * sa * 0.024 +
        elbowOutDir.z * 0.011;
      padRim.push(b.addVertex(rx, ry, rz, i / padMatSegs, 0.85, 'left_arm'));
    }
    const padTip = b.addVertex(
      eCenter.x + elbowOutDir.x * 0.014,
      eCenter.y + elbowOutDir.y * 0.014,
      eCenter.z + elbowOutDir.z * 0.014,
      0.5,
      1.0,
      'left_arm'
    );
    const padBack = b.addVertex(
      eCenter.x - elbowOutDir.x * 0.012,
      eCenter.y - elbowOutDir.y * 0.012,
      eCenter.z - elbowOutDir.z * 0.012,
      0.5,
      0.0,
      'left_arm'
    );
    loftLeftSleeve(padBase, padMid, () => 3); // Rubber collar
    loftLeftSleeve(padMid, padRim, () => 4); // Matte metal shell
    for (let i = 0; i < padMatSegs; i++) {
      const next = (i + 1) % padMatSegs;
      recLeftSleeve(padRim[i], padRim[next], padTip, 4);
      recLeftSleeve(padBase[next], padBase[i], padBack, 3);
    }
  }

  // Mirror Left Sleeve + Elbow Pad cleanly to Right Sleeve
  // Note: for Shadow Strike style, right sleeve fabric uses materialIndex 5 for asymmetric sleeve color!
  mirrorSkinnedArmSubmeshAcrossX(
    b,
    leftShoulderSocket,
    rightShoulderSocket,
    leftSleeveTris,
    'right_arm',
    style === 'shadow_jacket' ? (m) => (m === 0 ? 5 : m) : undefined
  );

  return finalizeSkinnedData(b, gender);
}

// ============================================================================
// 2. CONTOURED CHEST ARMOR CARRIER + MATTE METAL PLATES + SHOULDER STRAPS
// Material indices:
//   0 = Kevlar Ballistic Carrier Backing / Straps
//   1 = Matte Metal SAPI Ballistic Strike Plates
//   2 = Accent Trim / Buckles / Piping
// ============================================================================
export function buildSkinnedChestArmorData(
  gender: BareboneGender,
  extraOffset = 0
): SkinnedMeshPartData {
  const p = getBareboneProportions(gender);
  const b = new SculptedMeshBuilder();
  const isFemale = gender === 'female';
  const c = 0.033 + extraOffset;

  // Anatomical Kevlar Plate Carrier Wrap (ergonomic waist -> ribs -> chest -> upper sternum taper)
  const makeCarrierRing = (
    y: number,
    rx: number,
    rzF: number,
    rzB: number,
    zOff: number,
    vCoord: number,
    sculpt?: (i: number, pos: Vec3) => Vec3
  ) =>
    makeJacketRing(b, y, rx, rzF, rzB, zOff, vCoord, (i, pos) => {
      // Slightly pinched side cummerbund & contoured front/back plate faces clearing jacket placket
      if (i === 4 || i === 12) pos.x *= 0.94;
      if (i === 0) pos.z += isFemale ? 0.008 : 0.022;
      if (i === 1 || i === 15) pos.z += isFemale ? 0.005 : 0.014;
      if (i === 8) pos.z -= 0.012;
      return sculpt ? sculpt(i, pos) : pos;
    });

  const armpitY = p.clavicleY - 0.135;
  const chestMidY = p.clavicleY - 0.088;
  const chestUpperY = p.clavicleY - 0.04;

  const rVestBot = makeCarrierRing(
    p.hipY + 0.245,
    (p.waistWidth + p.chestWidth) * 0.46 + c * 0.9,
    p.waistDepth * 1.05 + c,
    p.chestDepth * 0.92 + c,
    0.005,
    0.1
  );
  const rVestRibs = makeCarrierRing(
    p.hipY + 0.34,
    p.waistWidth * 0.32 + p.chestWidth * 0.68 + c * 0.92,
    p.chestDepth * 0.99 + c,
    p.chestDepth * 0.96 + c,
    0.006,
    0.34
  );
  const rVestArmpit = makeCarrierRing(
    armpitY + 0.01,
    p.chestWidth * 0.87 + c * 0.72,
    p.chestDepth * 1.02 + p.bustProjection * 0.56 + c,
    p.chestDepth * 0.98 + c,
    0.006,
    0.58,
    (i, pos) => {
      if (i === 1 || i === 15) pos.z += p.bustProjection * 0.74;
      if (i === 2 || i === 14) pos.z += p.bustProjection * 0.42;
      return pos;
    }
  );
  const rVestUpper = makeCarrierRing(
    chestMidY + 0.02,
    p.chestWidth * 0.8 + c * 0.45,
    p.chestDepth * 1.0 + p.bustProjection * 0.65 + c * 0.95,
    p.chestDepth * 0.98 + c * 0.95,
    0.004,
    0.82,
    (i, pos) => {
      if (i === 1 || i === 15) pos.z += p.bustProjection * 0.88;
      // Taper sides smoothly away from shoulder sockets so arms move freely!
      if (i >= 3 && i <= 5) pos.x *= 0.84;
      if (i >= 11 && i <= 13) pos.x *= 0.84;
      return pos;
    }
  );
  const rVestTopInner = makeCarrierRing(
    chestMidY + 0.012,
    p.chestWidth * 0.74 + 0.015,
    p.chestDepth * 0.96 + p.bustProjection * 0.58 + 0.016,
    p.chestDepth * 0.94 + 0.016,
    0.004,
    0.94,
    (i, pos) => {
      if (i === 1 || i === 15) pos.z += p.bustProjection * 0.78;
      if (i >= 3 && i <= 5) pos.x *= 0.84;
      if (i >= 11 && i <= 13) pos.x *= 0.84;
      return pos;
    }
  );
  const rVestBotInner = makeCarrierRing(
    p.hipY + 0.252,
    (p.waistWidth + p.chestWidth) * 0.46 + 0.015,
    p.waistDepth * 1.04 + 0.015,
    p.chestDepth * 0.9 + 0.015,
    0.005,
    0.04
  );

  // Material assignment: front & back central armor facets = Matte Metal (1), sides = Kevlar (0), top/bottom lip = Trim (2)
  const vestMatFn = (seg: number) => {
    if (seg === 0 || seg === 15 || seg === 7 || seg === 8) return 1;
    if (seg === 1 || seg === 14 || seg === 6 || seg === 9) return 1;
    return 0;
  };
  b.loftRings(rVestBotInner, rVestBot, () => 2);
  b.loftRings(rVestBot, rVestRibs, vestMatFn);
  b.loftRings(rVestRibs, rVestArmpit, vestMatFn);
  b.loftRings(rVestArmpit, rVestUpper, vestMatFn);
  b.loftRings(rVestUpper, rVestTopInner, () => 2);

  // Sculpted SAPI Front Chest Plate & Mag Pouch Rig (Curved outward shell conforming to chest, zero box!)
  const addCurvedChestPlate = (
    yLow: number,
    yHigh: number,
    zOut: number,
    halfWLow: number,
    halfWHigh: number,
    matIdx: number,
    isBack = false
  ) => {
    const sign = isBack ? -1 : 1;
    const rows = 4;
    const cols = 6;
    const grid: number[][] = [];
    const backGrid: number[][] = [];
    for (let r = 0; r <= rows; r++) {
      const rv = r / rows;
      const y = THREE.MathUtils.lerp(yLow, yHigh, rv);
      const hw = THREE.MathUtils.lerp(halfWLow, halfWHigh, rv);
      const rowVerts: number[] = [];
      const bRowVerts: number[] = [];
      for (let col = 0; col <= cols; col++) {
        const cu = col / cols;
        const xNorm = cu * 2 - 1;
        const x = xNorm * hw;
        // Anatomical elliptical chest/back curvature + chamfered outer edges
        const xFrac = Math.min(0.92, Math.abs(x) / (p.chestWidth * 0.92));
        const curve = Math.pow(Math.max(0.08, 1 - Math.pow(xFrac, 1.85)), 0.52);
        const edgePinch =
          (1 - Math.pow(Math.abs(xNorm), 2.8)) *
          (1 - Math.pow(Math.abs(rv * 2 - 1), 3.0) * 0.45);
        const bustBoost =
          !isBack && isFemale
            ? p.bustProjection * (0.55 + 0.55 * Math.sin(rv * Math.PI)) * curve
            : 0;
        const pecCenterBoost = !isBack && !isFemale ? 0.02 * curve : 0;
        const baseZ = sign * (p.chestDepth * 1.04 + c + 0.008) * curve + bustBoost + pecCenterBoost;
        const outerZ = baseZ + sign * (zOut * (0.45 + 0.55 * edgePinch) + 0.006);
        const innerZ = baseZ - sign * 0.001;
        rowVerts.push(b.addVertex(x, y, outerZ, cu, rv, 'central'));
        bRowVerts.push(b.addVertex(x, y, innerZ, cu, rv, 'central'));
      }
      grid.push(rowVerts);
      backGrid.push(bRowVerts);
    }

    for (let r = 0; r < rows; r++) {
      for (let col = 0; col < cols; col++) {
        if (isBack) {
          b.addQuad(grid[r][col + 1], grid[r][col], grid[r + 1][col], grid[r + 1][col + 1], matIdx);
          b.addQuad(backGrid[r][col], backGrid[r][col + 1], backGrid[r + 1][col + 1], backGrid[r + 1][col], matIdx);
        } else {
          b.addQuad(grid[r][col], grid[r][col + 1], grid[r + 1][col + 1], grid[r + 1][col], matIdx);
          b.addQuad(backGrid[r][col + 1], backGrid[r][col], backGrid[r + 1][col], backGrid[r + 1][col + 1], matIdx);
        }
      }
    }
    // Stitch perimeter cleanly so plate is 100% closed manifold!
    for (let col = 0; col < cols; col++) {
      if (isBack) {
        b.addQuad(backGrid[0][col + 1], backGrid[0][col], grid[0][col], grid[0][col + 1], 2);
        b.addQuad(grid[rows][col + 1], grid[rows][col], backGrid[rows][col], backGrid[rows][col + 1], 2);
      } else {
        b.addQuad(backGrid[0][col], backGrid[0][col + 1], grid[0][col + 1], grid[0][col], 2);
        b.addQuad(grid[rows][col], grid[rows][col + 1], backGrid[rows][col + 1], backGrid[rows][col], 2);
      }
    }
    for (let r = 0; r < rows; r++) {
      if (isBack) {
        b.addQuad(grid[r][0], backGrid[r][0], backGrid[r + 1][0], grid[r + 1][0], 2);
        b.addQuad(backGrid[r][cols], grid[r][cols], grid[r + 1][cols], backGrid[r + 1][cols], 2);
      } else {
        b.addQuad(backGrid[r][0], grid[r][0], grid[r + 1][0], backGrid[r + 1][0], 2);
        b.addQuad(grid[r][cols], backGrid[r][cols], backGrid[r + 1][cols], grid[r + 1][cols], 2);
      }
    }
  };

  // Front shooter's-cut chest strike plate (tapers toward upper sternum) + Back spine carrier plate
  addCurvedChestPlate(
    p.hipY + 0.30,
    chestUpperY + 0.005,
    0.016,
    p.chestWidth * 0.72,
    p.chestWidth * 0.44,
    1,
    false
  );
  // Front lower tactical chest rig MOLLE panel
  addCurvedChestPlate(
    p.hipY + 0.255,
    p.hipY + 0.335,
    0.022,
    p.chestWidth * 0.68,
    p.chestWidth * 0.66,
    0,
    false
  );
  // Back armored plate
  addCurvedChestPlate(
    p.hipY + 0.28,
    chestUpperY + 0.01,
    0.015,
    p.chestWidth * 0.68,
    p.chestWidth * 0.48,
    1,
    true
  );

  // Curved Kevlar Shoulder Straps connecting Front Plate over Clavicle/Traps to Back Plate!
  [-1, 1].forEach((sideSign) => {
    const xCenter = sideSign * (p.chestWidth * 0.46);
    const strapHalfW = 0.026;
    const strapThick = 0.012;
    const pts: [number, number, number][] = [
      [xCenter, chestUpperY - 0.005, p.chestDepth * 0.78 + c],
      [xCenter * 1.04, p.clavicleY + 0.022, p.chestDepth * 0.42 + c],
      [xCenter * 1.05, p.clavicleY + 0.028, 0.0],
      [xCenter * 1.04, p.clavicleY + 0.022, -(p.chestDepth * 0.44 + c)],
      [xCenter, chestUpperY - 0.005, -(p.chestDepth * 0.78 + c)],
    ];

    const strapRings: number[][] = [];
    for (let s = 0; s < pts.length; s++) {
      const [px, py, pz] = pts[s];
      const prev = pts[Math.max(0, s - 1)];
      const next = pts[Math.min(pts.length - 1, s + 1)];
      const ty = next[1] - prev[1];
      const tz = next[2] - prev[2];
      const tLen = Math.hypot(ty, tz) || 1;
      // Normal in YZ plane pointing outward-upward from torso center
      let ny = tz / tLen;
      let nz = -ty / tLen;
      if (ny * (py - (p.hipY + 0.25)) + nz * pz < 0) {
        ny = -ny;
        nz = -nz;
      }
      const makePt = (dx: number, dn: number) =>
        b.addVertex(px + dx, py + ny * dn, pz + nz * dn, dx > 0 ? 1 : 0, s / (pts.length - 1), 'central');
      strapRings.push([
        makePt(-strapHalfW, 0),
        makePt(strapHalfW, 0),
        makePt(strapHalfW, strapThick),
        makePt(-strapHalfW, strapThick),
      ]);
    }
    for (let s = 0; s < strapRings.length - 1; s++) {
      const mat = s === 0 || s === strapRings.length - 2 ? 2 : 0;
      b.loftRings(strapRings[s], strapRings[s + 1], () => mat);
    }
    const rStart = strapRings[0];
    b.addQuad(rStart[0], rStart[3], rStart[2], rStart[1], 2);
    const rEnd = strapRings[strapRings.length - 1];
    b.addQuad(rEnd[0], rEnd[1], rEnd[2], rEnd[3], 2);
  });

  // Contoured Shoulder Pauldron Armor Caps (bound cleanly to UpperArm + Shoulder)
  const joints = getBareboneJointWorldPositions(gender);
  const armScale = isFemale ? 0.88 : 1.0;
  [-1, 1].forEach((sideSign) => {
    const isLeft = sideSign > 0;
    const region: BareboneRegionTag = isLeft ? 'left_arm' : 'right_arm';
    const bSh: BareboneBoneName = isLeft ? 'Left_Shoulder' : 'Right_Shoulder';
    const bUA: BareboneBoneName = isLeft ? 'Left_UpperArm' : 'Right_UpperArm';
    const shPos = joints[bUA];
    const elPos = joints[isLeft ? 'Left_Forearm' : 'Right_Forearm'];
    const armAxis = new THREE.Vector3(
      elPos[0] - shPos[0],
      elPos[1] - shPos[1],
      elPos[2] - shPos[2]
    ).normalize();
    const frontVec = new THREE.Vector3(0, 0, 1);
    const upVec = new THREE.Vector3().crossVectors(frontVec, armAxis).normalize();
    if (upVec.y < 0) upVec.negate();
    const realFront = new THREE.Vector3().crossVectors(armAxis, upVec).normalize();
    if (realFront.z < 0) realFront.negate();

    const pWeights: [BareboneBoneName, number][] = [
      [bSh, 0.32],
      [bUA, 0.68],
    ];
    const slices = [0.02, 0.08, 0.145, 0.2];
    const outerRings: number[][] = [];
    const innerRings: number[][] = [];
    for (let sIdx = 0; sIdx < slices.length; sIdx++) {
      const dist = slices[sIdx];
      const arcHalf = THREE.MathUtils.lerp(0.88, 1.05, Math.sin((sIdx / (slices.length - 1)) * Math.PI));
      const rF = (0.059 * armScale + 0.021 + extraOffset) * (sIdx === 3 ? 0.92 : 1.0);
      const rU = (0.067 * armScale + 0.022 + extraOffset) * (sIdx === 3 ? 0.92 : 1.0);
      const cx = shPos[0] + armAxis.x * dist;
      const cy = shPos[1] + armAxis.y * dist;
      const cz = shPos[2] + armAxis.z * dist;

      const oRing: number[] = [];
      const iRing: number[] = [];
      for (let k = 0; k <= 6; k++) {
        const u = k / 6;
        const ang = Math.PI * 0.5 + (u - 0.5) * Math.PI * arcHalf;
        const cf = Math.cos(ang);
        const cu = Math.sin(ang);
        const ox = cx + realFront.x * cf * rF + upVec.x * cu * rU;
        const oy = cy + realFront.y * cf * rF + upVec.y * cu * rU;
        const oz = cz + realFront.z * cf * rF + upVec.z * cu * rU;
        oRing.push(b.addVertex(ox, oy, oz, u, sIdx / (slices.length - 1), region, pWeights));
        const ix = cx + realFront.x * cf * (rF - 0.008) + upVec.x * cu * (rU - 0.008);
        const iy = cy + realFront.y * cf * (rF - 0.008) + upVec.y * cu * (rU - 0.008);
        const iz = cz + realFront.z * cf * (rF - 0.008) + upVec.z * cu * (rU - 0.008);
        iRing.push(b.addVertex(ix, iy, iz, u, sIdx / (slices.length - 1), region, pWeights));
      }
      outerRings.push(oRing);
      innerRings.push(iRing);
    }

    for (let sIdx = 0; sIdx < slices.length - 1; sIdx++) {
      const m = sIdx === 1 ? 1 : 0;
      for (let k = 0; k < 6; k++) {
        if (isLeft) {
          b.addQuad(outerRings[sIdx + 1][k], outerRings[sIdx + 1][k + 1], outerRings[sIdx][k + 1], outerRings[sIdx][k], m);
          b.addQuad(innerRings[sIdx][k], innerRings[sIdx][k + 1], innerRings[sIdx + 1][k + 1], innerRings[sIdx + 1][k], 0);
        } else {
          b.addQuad(outerRings[sIdx][k], outerRings[sIdx][k + 1], outerRings[sIdx + 1][k + 1], outerRings[sIdx + 1][k], m);
          b.addQuad(innerRings[sIdx + 1][k], innerRings[sIdx + 1][k + 1], innerRings[sIdx][k + 1], innerRings[sIdx][k], 0);
        }
      }
    }
    // Close top & bottom edges of pauldron shell
    for (let k = 0; k < 6; k++) {
      if (isLeft) {
        b.addQuad(outerRings[0][k], outerRings[0][k + 1], innerRings[0][k + 1], innerRings[0][k], 2);
        b.addQuad(innerRings[3][k], innerRings[3][k + 1], outerRings[3][k + 1], outerRings[3][k], 2);
      } else {
        b.addQuad(innerRings[0][k], innerRings[0][k + 1], outerRings[0][k + 1], outerRings[0][k], 2);
        b.addQuad(outerRings[3][k], outerRings[3][k + 1], innerRings[3][k + 1], innerRings[3][k], 2);
      }
    }
  });

  return finalizeSkinnedData(b, gender);
}

// ============================================================================
// 3. FULL-LENGTH TACTICAL PANTS (WAIST TO ANKLES) + INTEGRATED KNEE ARMOR
// Material indices:
//   0 = Tactical Fabric (Main Trousers)
//   1 = Kevlar-Style Reinforced Panels (Thigh Cargo & Shin Guards)
//   2 = Molded Rubber Knee Armor Cushion + Straps
//   3 = Matte Metal Knee Armor Shell + Trim
// ============================================================================
export function buildSkinnedPantsData(
  gender: BareboneGender,
  style: PantsOutfitStyle
): SkinnedMeshPartData {
  const p = getBareboneProportions(gender);
  const b = new SculptedMeshBuilder();
  const isFemale = gender === 'female';
  const c = style === 'hakama' ? 0.022 : 0.0175;

  const pelvisBotY = p.hipY - 0.088;
  const rPelvisBot = makeJacketRing(
    b,
    pelvisBotY,
    p.pelvisWidth * 0.96 + c,
    p.pelvisDepth * 0.9 + c,
    p.pelvisDepth * 1.06 + c,
    -0.008,
    0.72,
    (i, pos) => {
      if (i === 6 || i === 10) pos.z -= isFemale ? 0.016 : 0.01;
      if (i === 0) pos.z -= 0.01;
      if (i === 8) pos.z += 0.008;
      return pos;
    }
  );
  const rHip = makeJacketRing(
    b,
    p.hipY,
    p.pelvisWidth * 1.04 + c,
    p.pelvisDepth * 0.96 + c,
    p.pelvisDepth * 1.1 + c,
    -0.004,
    0.82,
    (i, pos) => {
      if (i >= 6 && i <= 10) pos.z -= isFemale ? 0.022 : 0.014;
      return pos;
    }
  );
  const rPelvisUpper = makeJacketRing(
    b,
    p.hipY + 0.068,
    p.pelvisWidth * 0.98 + c,
    p.pelvisDepth * 0.92 + c,
    p.pelvisDepth * 0.96 + c,
    0.0,
    0.9,
    (i, pos) => {
      if (i === 0) pos.z += 0.005;
      return pos;
    }
  );
  const rWaistBand = makeJacketRing(
    b,
    p.hipY + 0.112,
    p.pelvisWidth * 0.92 + c * 1.08,
    p.pelvisDepth * 0.88 + c * 1.08,
    p.pelvisDepth * 0.92 + c * 1.08,
    0.002,
    0.96
  );
  const rWaistInner = makeJacketRing(
    b,
    p.hipY + 0.104,
    p.pelvisWidth * 0.88 + 0.008,
    p.pelvisDepth * 0.85 + 0.008,
    p.pelvisDepth * 0.89 + 0.008,
    0.002,
    0.99
  );

  b.loftRings(rPelvisBot, rHip);
  b.loftRings(rHip, rPelvisUpper);
  b.loftRings(rPelvisUpper, rWaistBand, () => 1); // Kevlar reinforced waistband
  b.loftRings(rWaistBand, rWaistInner, () => 1);

  // Pelvis Saddle Split -> Left & Right Full-Length Trouser Legs
  const perineumSaddle = b.addVertex(0, pelvisBotY - 0.036, -0.004, 0.5, 0.7, 'central');
  const leftLegSocket = [
    rPelvisBot[0],
    rPelvisBot[1],
    rPelvisBot[2],
    rPelvisBot[3],
    rPelvisBot[4],
    rPelvisBot[5],
    rPelvisBot[6],
    rPelvisBot[7],
    rPelvisBot[8],
    perineumSaddle,
  ];
  const rightLegSocket = [
    rPelvisBot[0],
    rPelvisBot[15],
    rPelvisBot[14],
    rPelvisBot[13],
    rPelvisBot[12],
    rPelvisBot[11],
    rPelvisBot[10],
    rPelvisBot[9],
    rPelvisBot[8],
    perineumSaddle,
  ];

  const leftLegTris: [number, number, number, number][] = [];
  const recLeftLeg = (ta: number, tb: number, tc: number, mIdx = 0) => {
    if (ta === tb || tb === tc || tc === ta) return;
    b.addTri(ta, tb, tc, mIdx);
    leftLegTris.push([ta, tb, tc, mIdx]);
  };
  const loftLeftLeg = (low: number[], high: number[], matFn?: (i: number) => number) => {
    const n = low.length;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const m = matFn ? matFn(i) : 0;
      recLeftLeg(low[i], low[next], high[next], m);
      recLeftLeg(low[i], high[next], high[i], m);
    }
  };

  {
    const hipX = p.hipHalfWidth;
    const uniformLegAngles: number[] = [];
    for (let i = 0; i < 10; i++) uniformLegAngles.push((i / 10) * Math.PI * 2);

    const makePantRing = (
      cx: number,
      y: number,
      cz: number,
      rx: number,
      rz: number,
      vCoord: number,
      sculpt?: (i: number, ang: number, px: number, pz: number) => [number, number]
    ): number[] => {
      const ring: number[] = [];
      for (let i = 0; i < 10; i++) {
        const a = uniformLegAngles[i];
        let px = cx + Math.sin(a) * rx;
        let pz = cz + Math.cos(a) * rz;
        if (sculpt) [px, pz] = sculpt(i, a, px, pz);
        // Symmetric UV (0 -> 1 -> 0) prevents reverse texture strip
        const u = i <= 5 ? i / 5 : (10 - i) / 5;
        ring.push(b.addVertex(px, y, pz, u, vCoord, 'left_leg'));
      }
      return ring;
    };

    const cargoBoost = style === 'cargo_strike' ? 0.008 : 0.005;
    const legClear = c;
    const rThighUp = makePantRing(
      hipX * 1.04,
      p.hipY - 0.145,
      0.0,
      p.thighRadiusX + legClear,
      p.thighRadiusZ + legClear,
      0.66
    );
    const rThighCargo = makePantRing(
      hipX * 1.02,
      p.hipY - 0.21,
      0.003,
      p.thighRadiusX * 0.94 + legClear + cargoBoost,
      p.thighRadiusZ * 0.95 + legClear,
      0.58,
      (i, a, px, pz) => {
        // Sculpted outer-thigh tactical cargo pocket relief (i=2,3 lateral side)
        if (Math.sin(a) > 0.55) return [px + 0.009, pz];
        return [px, pz];
      }
    );
    const rThighMid = makePantRing(
      hipX * 1.01,
      p.hipY - 0.27,
      0.005,
      p.thighRadiusX * 0.89 + legClear,
      p.thighRadiusZ * 0.9 + legClear,
      0.5,
      (_i, a, px, pz) => (Math.sin(a) > 0.6 ? [px + 0.006, pz] : [px, pz])
    );
    const rThighLow = makePantRing(
      hipX * 0.98,
      p.hipY - 0.34,
      0.008,
      p.thighRadiusX * 0.78 + legClear + 0.002,
      p.thighRadiusZ * 0.8 + legClear + 0.002,
      0.42
    );
    const rKneeUp = makePantRing(
      hipX * 0.96,
      p.kneeY + 0.032,
      0.009,
      p.calfRadiusX * 1.12 + legClear + 0.003,
      p.calfRadiusZ * 1.1 + legClear + 0.004,
      0.35
    );
    const rKnee = makePantRing(
      hipX * 0.96,
      p.kneeY,
      0.01,
      p.calfRadiusX * 1.08 + legClear + 0.004,
      p.calfRadiusZ * 1.07 + legClear + 0.005,
      0.3,
      (_i, ang, px, pz) => (Math.cos(ang) > 0.55 ? [px, pz + 0.009] : [px, pz])
    );
    const rKneeLow = makePantRing(
      hipX * 0.955,
      p.kneeY - 0.034,
      0.002,
      p.calfRadiusX * 1.06 + legClear + 0.002,
      p.calfRadiusZ * 1.07 + legClear + 0.002,
      0.25
    );
    const rCalfUp = makePantRing(
      hipX * 0.95,
      p.calfY + 0.06,
      -0.008,
      p.calfRadiusX * 1.06 + legClear,
      p.calfRadiusZ * 1.12 + legClear,
      0.19,
      (_i, ang, px, pz) => (Math.cos(ang) < -0.35 ? [px, pz - 0.015] : [px, pz])
    );
    const rCalfMid = makePantRing(
      hipX * 0.945,
      p.calfY - 0.03,
      -0.012,
      p.calfRadiusX * 0.94 + legClear,
      p.calfRadiusZ * 0.98 + legClear,
      0.13
    );
    const rCalfLow = makePantRing(
      hipX * 0.94,
      (p.calfY + p.ankleY) * 0.5 - 0.012,
      -0.016,
      p.calfRadiusX * 0.78 + legClear + 0.003,
      p.calfRadiusZ * 0.82 + legClear + 0.003,
      0.08,
      (i, _a, px, pz) => {
        // Realistic fabric blousing fold just above boot collar!
        const fold = i % 2 === 0 ? 0.0028 : -0.001;
        return [px + Math.sin((i / 10) * Math.PI * 2) * fold, pz + Math.cos((i / 10) * Math.PI * 2) * fold];
      }
    );
    // Ankle cuff reaches cleanly below boot top (p.ankleY - 0.024) so ZERO skin ever peeks out!
    const rAnkle = makePantRing(
      hipX * 0.94,
      p.ankleY - 0.024,
      -0.018,
      p.calfRadiusX * 0.67 + 0.008,
      p.calfRadiusZ * 0.71 + 0.008,
      0.02
    );

    loftLeftLeg(rThighUp, leftLegSocket);
    // Lateral Kevlar cargo pocket material (segments 1..3) + inner thigh abrasion guard
    loftLeftLeg(rThighCargo, rThighUp, (i) => (i >= 1 && i <= 3 ? 1 : 0));
    loftLeftLeg(rThighMid, rThighCargo, (i) => (i >= 1 && i <= 3 ? 1 : 0));
    loftLeftLeg(rThighLow, rThighMid);
    loftLeftLeg(rKneeUp, rThighLow);
    loftLeftLeg(rKnee, rKneeUp, (i) => (i === 0 || i === 9 ? 2 : 0));
    loftLeftLeg(rKneeLow, rKnee, (i) => (i === 0 || i === 9 ? 2 : 0));
    loftLeftLeg(rCalfUp, rKneeLow, (i) => (i === 0 || i === 9 ? 1 : 0)); // Front Kevlar shin panel
    loftLeftLeg(rCalfMid, rCalfUp, (i) => (i === 0 || i === 9 ? 1 : 0));
    loftLeftLeg(rCalfLow, rCalfMid);
    loftLeftLeg(rAnkle, rCalfLow);

    // Integrated Molded Rubber + Matte Metal Knee Armor Pad (sculpted right over rKnee!)
    const kneeCx = hipX * 0.96;
    const kneeCy = p.kneeY + 0.004;
    const kneeCz = 0.01 + p.calfRadiusZ * 1.07 + legClear + 0.013;

    const kBase: number[] = [];
    const kMid: number[] = [];
    const kRim: number[] = [];
    const kSegs = 8;
    for (let i = 0; i < kSegs; i++) {
      const ang = (i / kSegs) * Math.PI * 2;
      const sx = Math.sin(ang);
      const cy = Math.cos(ang);
      const wrapZ = -(sx * sx) * 0.012;
      kBase.push(
        b.addVertex(
          kneeCx + sx * 0.044,
          kneeCy + cy * 0.052,
          kneeCz - 0.008 + wrapZ,
          i / kSegs,
          0.1,
          'left_leg'
        )
      );
      kMid.push(
        b.addVertex(
          kneeCx + sx * 0.036,
          kneeCy + cy * 0.042,
          kneeCz + 0.007 + wrapZ * 0.7,
          i / kSegs,
          0.5,
          'left_leg'
        )
      );
      kRim.push(
        b.addVertex(
          kneeCx + sx * 0.022,
          kneeCy + cy * 0.026,
          kneeCz + 0.013 + wrapZ * 0.4,
          i / kSegs,
          0.85,
          'left_leg'
        )
      );
    }
    const kTip = b.addVertex(kneeCx, kneeCy, kneeCz + 0.016, 0.5, 1.0, 'left_leg');
    const kBack = b.addVertex(kneeCx, kneeCy, kneeCz - 0.014, 0.5, 0.0, 'left_leg');
    // Note: in XY front plane, (sin(a), cos(a)) moves CW from +Y to +X -> loft kMid -> kBase for +Z outward!
    loftLeftLeg(kMid, kBase, () => 2); // Rubber collar
    loftLeftLeg(kRim, kMid, () => 3); // Matte metal hard cap
    for (let i = 0; i < kSegs; i++) {
      const next = (i + 1) % kSegs;
      recLeftLeg(kRim[next], kRim[i], kTip, 3);
      recLeftLeg(kBase[i], kBase[next], kBack, 2);
    }
  }

  mirrorSkinnedArmSubmeshAcrossX(b, leftLegSocket, rightLegSocket, leftLegTris, 'right_leg');

  return finalizeSkinnedData(b, gender);
}

// ============================================================================
// 4. CONTOURED SYNTHETIC LEATHER UTILITY BELT, MATTE METAL BUCKLE & POUCHES
// Material indices:
//   0 = Synthetic Leather Strap & Holster
//   1 = Matte Metal Cobra Buckle & Clips
//   2 = Kevlar Tactical Pouches
// ============================================================================
export function buildSkinnedBeltData(gender: BareboneGender): SkinnedMeshPartData {
  const p = getBareboneProportions(gender);
  const b = new SculptedMeshBuilder();
  const c = 0.021;

  const yBot = p.hipY + 0.044;
  const yTop = p.hipY + 0.098;
  const rx = p.pelvisWidth * 0.99 + c;
  const rzF = p.pelvisDepth * 0.93 + c;
  const rzB = p.pelvisDepth * 0.98 + c;

  const rInBot = makeJacketRing(b, yBot, rx - 0.008, rzF - 0.008, rzB - 0.008, 0, 0.05);
  const rOutBot = makeJacketRing(b, yBot - 0.002, rx + 0.006, rzF + 0.007, rzB + 0.006, 0, 0.25);
  const rOutTop = makeJacketRing(b, yTop + 0.002, rx + 0.005, rzF + 0.007, rzB + 0.006, 0, 0.75);
  const rInTop = makeJacketRing(b, yTop, rx - 0.008, rzF - 0.008, rzB - 0.008, 0, 0.95);

  b.loftRings(rInBot, rOutBot, () => 0);
  b.loftRings(rOutBot, rOutTop, (seg) => (seg === 0 || seg === 15 ? 1 : 0));
  b.loftRings(rOutTop, rInTop, () => 0);

  // Sculpted Matte Metal Cobra Buckle at front center
  const bCenterY = (yBot + yTop) * 0.5;
  const bFrontZ = rzF + 0.011;
  const addContouredBlock = (
    cx: number,
    cy: number,
    cz: number,
    hw: number,
    hh: number,
    hd: number,
    yaw: number,
    matIdx: number,
    region: BareboneRegionTag = 'central'
  ) => {
    const cyaw = Math.cos(yaw);
    const syaw = Math.sin(yaw);
    const pt = (lx: number, ly: number, lz: number, u: number, v: number) =>
      b.addVertex(
        cx + lx * cyaw + lz * syaw,
        cy + ly,
        cz - lx * syaw + lz * cyaw,
        u,
        v,
        region
      );
    // Chamfered 8-vert front face & 8-vert back face (sleek tactical bevel)
    const ch = 0.006;
    const makeRing = (zOff: number, inset: number, vCoord: number) => [
      pt(-(hw - ch) * inset, -(hh - inset), zOff, 0.2, vCoord),
      pt((hw - ch) * inset, -(hh - inset), zOff, 0.8, vCoord),
      pt(hw * inset, -(hh - ch) * inset, zOff, 1.0, vCoord),
      pt(hw * inset, (hh - ch) * inset, zOff, 1.0, vCoord),
      pt((hw - ch) * inset, hh * inset, zOff, 0.8, vCoord),
      pt(-(hw - ch) * inset, hh * inset, zOff, 0.2, vCoord),
      pt(-hw * inset, (hh - ch) * inset, zOff, 0.0, vCoord),
      pt(-hw * inset, -(hh - ch) * inset, zOff, 0.0, vCoord),
    ];
    const rBack = makeRing(-hd, 0.95, 0.0);
    const rMid = makeRing(hd * 0.4, 1.0, 0.6);
    const rFront = makeRing(hd, 0.82, 1.0);
    // Note: in XY ring goes CCW around +Z! So loft(rBack, rMid) points outward laterally, front cap CCW!
    b.loftRings(rBack, rMid, () => matIdx);
    b.loftRings(rMid, rFront, () => matIdx);
    const cFront = pt(0, 0, hd + 0.002, 0.5, 0.5);
    const cBack = pt(0, 0, -hd, 0.5, 0.5);
    for (let i = 0; i < 8; i++) {
      const next = (i + 1) % 8;
      b.addTri(rFront[i], rFront[next], cFront, matIdx);
      b.addTri(rBack[next], rBack[i], cBack, matIdx);
    }
  };

  // Front Cobra Buckle (Matte Metal)
  addContouredBlock(0, bCenterY, bFrontZ, 0.038, 0.03, 0.011, 0, 1);
  // Left & Right Hip Tactical Mag Pouches (Kevlar)
  addContouredBlock(rx + 0.01, bCenterY - 0.005, 0.02, 0.036, 0.044, 0.016, -Math.PI * 0.48, 2);
  addContouredBlock(-(rx + 0.01), bCenterY - 0.005, 0.02, 0.036, 0.044, 0.016, Math.PI * 0.48, 2);
  // Rear Utility Pouch (Kevlar)
  addContouredBlock(0, bCenterY - 0.004, -(rzB + 0.015), 0.068, 0.038, 0.016, Math.PI, 2);

  return finalizeSkinnedData(b, gender);
}

// ============================================================================
// 5. SCULPTED MULTI-MATERIAL COMBAT BOOT (STATIC PER-FOOT MESH, ZERO BOXES)
// Material indices:
//   0 = Synthetic Leather Upper & Toe Cap
//   1 = Molded Rubber Lugged Outsole & Heel Counter
//   2 = Tactical Fabric / Kevlar Ankle Collar
//   3 = Matte Metal Accent Trim / Sole Pulse Strip
// ============================================================================
export function buildCombatBootData(gender: BareboneGender): StaticMeshPartData {
  const p = getBareboneProportions(gender);
  const b = new SculptedMeshBuilder();

  // Foot bone is at [±hipX*0.94, 0.036, 0.055], Ankle is at [±hipX*0.94, p.ankleY, -0.018]
  // So in Left_Foot local space: ground Y = -0.036, ankle center = (0, p.ankleY - 0.036, -0.073)
  const groundY = -0.036;
  const soleTopY = groundY + 0.022;
  const ankleLocalY = p.ankleY - 0.036;
  const ankleLocalZ = -0.073;
  const footLen = p.footLength;
  const halfW = p.footWidth * 0.56;

  // Build anatomical boot footprint rings from sole bottom -> outsole rim -> leather vamp -> ankle cuff
  const makeBootFootRing = (
    y: number,
    zRear: number,
    zFront: number,
    wScale: number,
    vCoord: number,
    archLift = 0
  ): number[] => {
    const segs = 14;
    const ring: number[] = [];
    for (let i = 0; i <= segs; i++) {
      const theta = Math.PI + (i / segs) * Math.PI * 2;
      const sx = Math.sin(theta);
      const cz = Math.cos(theta);
      // Taper slightly narrower at heel (cz < 0), anatomical rounded forefoot (cz > 0)
      const widthTaper = cz >= 0 ? 1.0 - 0.14 * cz * cz : 0.78 + 0.12 * (1 + cz);
      const px = sx * halfW * wScale * widthTaper;
      const pz = cz >= 0 ? THREE.MathUtils.lerp(0, zFront, Math.pow(cz, 0.85)) : THREE.MathUtils.lerp(0, zRear, Math.pow(-cz, 0.85));
      const py = y + (cz > 0.25 ? archLift * (cz - 0.25) : 0);
      ring.push(b.addVertex(px, py, pz, i / segs, vCoord, 'left_leg'));
    }
    b.linkSeamPair(ring[0], ring[segs]);
    return ring;
  };

  const zBack = -0.132;
  const zToe = footLen * 0.64;

  const rSoleBot = makeBootFootRing(groundY, zBack + 0.004, zToe - 0.004, 1.0, 0.04, 0.004);
  const rSoleMid = makeBootFootRing(groundY + 0.012, zBack, zToe, 1.06, 0.14, 0.005);
  const rSoleTop = makeBootFootRing(soleTopY, zBack + 0.002, zToe - 0.003, 1.02, 0.24, 0.003);
  const rVampLow = makeBootFootRing(soleTopY + 0.018, zBack + 0.006, zToe - 0.016, 0.96, 0.36);

  // Transition smoothly upward over instep toward ankle collar
  const makeAnkleBootRing = (y: number, zCenter: number, rx: number, rzFront: number, rzBack: number, vCoord: number): number[] => {
    const segs = 14;
    const ring: number[] = [];
    for (let i = 0; i <= segs; i++) {
      const theta = Math.PI + (i / segs) * Math.PI * 2;
      const sx = Math.sin(theta);
      const cz = Math.cos(theta);
      const px = sx * rx;
      const pz = zCenter + cz * (cz >= 0 ? rzFront : rzBack);
      ring.push(b.addVertex(px, y, pz, i / segs, vCoord, 'left_leg'));
    }
    b.linkSeamPair(ring[0], ring[segs]);
    return ring;
  };

  const rInstep = makeAnkleBootRing(soleTopY + 0.044, -0.02, halfW * 0.92, 0.095, 0.105, 0.52);
  const rAnkleBase = makeAnkleBootRing(ankleLocalY + 0.008, ankleLocalZ + 0.01, p.calfRadiusX * 0.8 + 0.021, 0.068, 0.064, 0.68);
  const rAnkleTop = makeAnkleBootRing(ankleLocalY + 0.052, ankleLocalZ, p.calfRadiusX * 0.78 + 0.022, 0.064, 0.06, 0.86);
  const rAnkleInner = makeAnkleBootRing(ankleLocalY + 0.042, ankleLocalZ, p.calfRadiusX * 0.68 + 0.008, 0.05, 0.048, 0.98);

  // Outsole bottom cap
  const soleCenter = b.addVertex(0, groundY, 0.01, 0.5, 0.0, 'left_leg');
  for (let i = 0; i < 14; i++) {
    b.addTri(rSoleBot[i + 1], rSoleBot[i], soleCenter, 1);
  }
  b.loftRings(rSoleBot, rSoleMid, () => 1, true); // Rubber outsole
  b.loftRings(rSoleMid, rSoleTop, () => 3, true); // Accent / matte metal welt strip
  b.loftRings(rSoleTop, rVampLow, () => 0, true); // Leather toe/lower vamp
  b.loftRings(rVampLow, rInstep, () => 0, true); // Leather instep & heel counter
  b.loftRings(rInstep, rAnkleBase, (i) => (i >= 5 && i <= 9 ? 3 : 0), true); // Speed-lace front tongue
  b.loftRings(rAnkleBase, rAnkleTop, () => 2, true); // Padded fabric/kevlar collar
  b.loftRings(rAnkleTop, rAnkleInner, () => 2, true); // Collar return lip

  return finalizeStaticData(b);
}

// ============================================================================
// CACHED GEOMETRY TEMPLATES FOR FAST CHARACTER SPAWNING
// ============================================================================
const topDataCache = new Map<string, SkinnedMeshPartData>();
const chestDataCache = new Map<string, SkinnedMeshPartData>();
const pantsDataCache = new Map<string, SkinnedMeshPartData>();
const beltDataCache = new Map<string, SkinnedMeshPartData>();
const bootDataCache = new Map<string, StaticMeshPartData>();

export function getCachedSkinnedTopData(
  gender: BareboneGender,
  style: TopOutfitStyle
): SkinnedMeshPartData {
  const key = `${gender}_${style}`;
  let data = topDataCache.get(key);
  if (!data) {
    data = buildSkinnedTopData(gender, style);
    topDataCache.set(key, data);
  }
  return data;
}

export function getCachedSkinnedChestArmorData(
  gender: BareboneGender,
  extraOffset = 0
): SkinnedMeshPartData {
  const key = `${gender}_${extraOffset.toFixed(3)}`;
  let data = chestDataCache.get(key);
  if (!data) {
    data = buildSkinnedChestArmorData(gender, extraOffset);
    chestDataCache.set(key, data);
  }
  return data;
}

export function getCachedSkinnedPantsData(
  gender: BareboneGender,
  style: PantsOutfitStyle
): SkinnedMeshPartData {
  const key = `${gender}_${style}`;
  let data = pantsDataCache.get(key);
  if (!data) {
    data = buildSkinnedPantsData(gender, style);
    pantsDataCache.set(key, data);
  }
  return data;
}

export function getCachedSkinnedBeltData(gender: BareboneGender): SkinnedMeshPartData {
  let data = beltDataCache.get(gender);
  if (!data) {
    data = buildSkinnedBeltData(gender);
    beltDataCache.set(gender, data);
  }
  return data;
}

export function buildTacticalGloveData(gender: BareboneGender): StaticMeshPartData {
  const b = new SculptedMeshBuilder();
  const scale = gender === 'female' ? 0.88 : 1.0;

  // Hand bone sits at wrist; palm extends along -Y ~ 0.085m
  const makeGloveRing = (
    y: number,
    rx: number,
    rz: number,
    vCoord: number,
    knuckleBoost = 0
  ): number[] => {
    const segs = 12;
    const ring: number[] = [];
    for (let i = 0; i <= segs; i++) {
      const th = (i / segs) * Math.PI * 2;
      const sx = Math.sin(th);
      const cz = Math.cos(th);
      const kb = cz > 0.25 ? knuckleBoost * (cz - 0.25) : 0;
      ring.push(b.addVertex(sx * rx, y, cz * (rz + kb), i / segs, vCoord, 'left_arm'));
    }
    b.linkSeamPair(ring[0], ring[segs]);
    return ring;
  };

  const rCuffTop = makeGloveRing(0.025, 0.031 * scale, 0.028 * scale, 0.05);
  const rWrist = makeGloveRing(-0.002, 0.032 * scale, 0.029 * scale, 0.25);
  const rPalm = makeGloveRing(-0.042, 0.037 * scale, 0.026 * scale, 0.55, 0.006 * scale);
  const rKnuckle = makeGloveRing(-0.068, 0.035 * scale, 0.025 * scale, 0.8, 0.009 * scale);
  const rTip = makeGloveRing(-0.088, 0.029 * scale, 0.021 * scale, 0.96);

  // Close top cuff & finger-opening end caps cleanly (looking from +Y down, sin/cos goes CW -> loft(lower, upper) points outward)
  const capTop = b.addVertex(0, 0.025, 0, 0.5, 0.0, 'left_arm');
  const capBot = b.addVertex(0, -0.09, 0, 0.5, 1.0, 'left_arm');
  for (let i = 0; i < 12; i++) {
    b.addTri(rCuffTop[i], rCuffTop[i + 1], capTop, 0);
    b.addTri(rTip[i + 1], rTip[i], capBot, 1);
  }
  b.loftRings(rWrist, rCuffTop, () => 0, true); // Synthetic leather wrist gauntlet
  b.loftRings(rPalm, rWrist, () => 0, true); // Leather palm wrap
  b.loftRings(rKnuckle, rPalm, (i) => (i <= 2 || i >= 10 ? 2 : 1), true); // Matte metal knuckle shell + Kevlar palm
  b.loftRings(rTip, rKnuckle, () => 1, true); // Kevlar finger guard

  return finalizeStaticData(b);
}

const gloveDataCache = new Map<string, StaticMeshPartData>();

export function getCachedTacticalGloveData(gender: BareboneGender): StaticMeshPartData {
  let data = gloveDataCache.get(gender);
  if (!data) {
    data = buildTacticalGloveData(gender);
    gloveDataCache.set(gender, data);
  }
  return data;
}

export function getCachedCombatBootData(gender: BareboneGender): StaticMeshPartData {
  let data = bootDataCache.get(gender);
  if (!data) {
    data = buildCombatBootData(gender);
    bootDataCache.set(gender, data);
  }
  return data;
}
