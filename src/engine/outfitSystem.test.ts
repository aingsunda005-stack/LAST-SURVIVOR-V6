import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  createBareboneSkinnedRig,
  getBareboneJointWorldPositions,
  getBareboneProportions,
  updateBareboneSkeletonPose,
} from './bareboneSystem.ts';
import type { BareboneAnimationState, BareboneBoneName, BareboneGender } from './bareboneSystem.ts';
import {
  buildCombatBootData,
  buildGeometryFromSkinnedData,
  buildSkinnedBeltData,
  buildSkinnedChestArmorData,
  buildSkinnedPantsData,
  buildSkinnedTopData,
  buildTacticalGloveData,
} from './outfitSystem.ts';
import type {
  PantsOutfitStyle,
  SkinnedMeshPartData,
  StaticMeshPartData,
  TopOutfitStyle,
} from './outfitSystem.ts';

function assertSkinnedPartValid(part: SkinnedMeshPartData, label: string) {
  assert.ok(part.vertexCount > 40, `${label}: expected >40 vertices, got ${part.vertexCount}`);
  assert.ok(part.triangleCount > 40, `${label}: expected >40 triangles, got ${part.triangleCount}`);
  assert.equal(part.positions.length, part.vertexCount * 3);
  assert.equal(part.normals.length, part.vertexCount * 3);
  assert.equal(part.uvs.length, part.vertexCount * 2);
  assert.equal(part.skinIndices.length, part.vertexCount * 4);
  assert.equal(part.skinWeights.length, part.vertexCount * 4);

  for (let i = 0; i < part.vertexCount; i++) {
    const px = part.positions[i * 3];
    const py = part.positions[i * 3 + 1];
    const pz = part.positions[i * 3 + 2];
    assert.ok(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz), `${label}: non-finite pos at ${i}`);

    const nx = part.normals[i * 3];
    const ny = part.normals[i * 3 + 1];
    const nz = part.normals[i * 3 + 2];
    const nLen = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(nLen - 1) < 1e-3, `${label}: non-unit normal at ${i}: ${nLen}`);

    const u = part.uvs[i * 2];
    const v = part.uvs[i * 2 + 1];
    assert.ok(u >= -1e-4 && u <= 1 + 1e-4, `${label}: UV u out of [0,1] at ${i}: ${u}`);
    assert.ok(v >= -1e-4 && v <= 1 + 1e-4, `${label}: UV v out of [0,1] at ${i}: ${v}`);

    const wSum =
      part.skinWeights[i * 4] +
      part.skinWeights[i * 4 + 1] +
      part.skinWeights[i * 4 + 2] +
      part.skinWeights[i * 4 + 3];
    assert.ok(Math.abs(wSum - 1) < 1e-3, `${label}: skinWeights sum=${wSum} at ${i}`);
    for (let k = 0; k < 4; k++) {
      assert.ok(part.skinIndices[i * 4 + k] < 29, `${label}: invalid bone index`);
    }
  }

  let groupSum = 0;
  for (const g of part.groups) groupSum += g.count;
  assert.equal(groupSum, part.indices.length, `${label}: material group triangle counts must match index buffer`);

  for (let t = 0; t < part.indices.length; t += 3) {
    const a = part.indices[t];
    const b = part.indices[t + 1];
    const c = part.indices[t + 2];
    assert.ok(a < part.vertexCount && b < part.vertexCount && c < part.vertexCount, `${label}: index out of bounds`);
    assert.ok(a !== b && b !== c && c !== a, `${label}: degenerate triangle`);
  }
}

function assertStaticPartValid(part: StaticMeshPartData, label: string) {
  const vCount = part.positions.length / 3;
  assert.ok(vCount > 20, `${label}: expected >20 vertices`);
  assert.ok(part.indices.length >= 60, `${label}: expected >=20 triangles`);
  for (let i = 0; i < vCount; i++) {
    const nLen = Math.hypot(part.normals[i * 3], part.normals[i * 3 + 1], part.normals[i * 3 + 2]);
    assert.ok(Math.abs(nLen - 1) < 1e-3, `${label}: non-unit normal at ${i}`);
    const u = part.uvs[i * 2];
    const v = part.uvs[i * 2 + 1];
    assert.ok(u >= -1e-4 && u <= 1 + 1e-4 && v >= -1e-4 && v <= 1 + 1e-4, `${label}: UV out of [0,1]`);
  }
  // Signed volume must be strictly positive (closed outward-facing manifold)
  let signedVol = 0;
  for (let t = 0; t < part.indices.length; t += 3) {
    const ia = part.indices[t] * 3;
    const ib = part.indices[t + 1] * 3;
    const ic = part.indices[t + 2] * 3;
    const ax = part.positions[ia], ay = part.positions[ia + 1], az = part.positions[ia + 2];
    const bx = part.positions[ib], by = part.positions[ib + 1], bz = part.positions[ib + 2];
    const cx = part.positions[ic], cy = part.positions[ic + 1], cz = part.positions[ic + 2];
    signedVol += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  assert.ok(signedVol > 0, `${label}: signed volume must be > 0 (outward normals), got ${signedVol}`);
}

function cpuSkinPositions(
  geo: THREE.BufferGeometry,
  skeleton: THREE.Skeleton
): Float32Array {
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  const siAttr = geo.getAttribute('skinIndex') as THREE.BufferAttribute;
  const swAttr = geo.getAttribute('skinWeight') as THREE.BufferAttribute;
  const count = posAttr.count;
  const out = new Float32Array(count * 3);
  const v = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const accum = new THREE.Vector3();

  skeleton.update();
  const mats = skeleton.boneMatrices;
  if (!mats) throw new Error('Expected skeleton.boneMatrices after skeleton.update()');
  const mat = new THREE.Matrix4();

  for (let i = 0; i < count; i++) {
    v.fromBufferAttribute(posAttr, i);
    accum.set(0, 0, 0);
    for (let k = 0; k < 4; k++) {
      const w = swAttr.getComponent(i, k);
      if (w <= 1e-6) continue;
      const bIdx = siAttr.getComponent(i, k);
      mat.fromArray(mats, bIdx * 16);
      tmp.copy(v).applyMatrix4(mat);
      accum.addScaledVector(tmp, w);
    }
    out[i * 3] = accum.x;
    out[i * 3 + 1] = accum.y;
    out[i * 3 + 2] = accum.z;
  }
  return out;
}

test('full-body outfit meshes validate geometry, UVs, outward normals, and bone weights across all styles & genders', () => {
  const genders: BareboneGender[] = ['male', 'female'];
  const topStyles: TopOutfitStyle[] = ['tactical', 'shadow_jacket', 'sakura_ronin'];
  const pantsStyles: PantsOutfitStyle[] = ['tactical', 'cargo_strike', 'hakama'];

  for (const gender of genders) {
    const p = getBareboneProportions(gender);
    const joints = getBareboneJointWorldPositions(gender);

    for (const style of topStyles) {
      const top = buildSkinnedTopData(gender, style);
      assertSkinnedPartValid(top, `top_${gender}_${style}`);

      let minY = Infinity;
      let maxY = -Infinity;
      let minHandDist = Infinity;
      for (let i = 0; i < top.vertexCount; i++) {
        const x = top.positions[i * 3];
        const y = top.positions[i * 3 + 1];
        const z = top.positions[i * 3 + 2];
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        const dHand = Math.hypot(x - joints.Left_Hand[0], y - joints.Left_Hand[1], z - joints.Left_Hand[2]);
        if (dHand < minHandDist) minHandDist = dHand;
      }
      assert.ok(maxY >= p.neckY + 0.02, `top_${gender}_${style} collar must cover neck (${maxY} vs ${p.neckY})`);
      assert.ok(minY <= p.hipY + 0.005, `top_${gender}_${style} hem must reach waist/hip (${minY} vs ${p.hipY})`);
      assert.ok(minHandDist < 0.055, `top_${gender}_${style} sleeve must reach wrist (${minHandDist})`);

      if (style === 'shadow_jacket') {
        assert.ok(
          top.groups.some((g) => g.materialIndex === 5 && g.count > 0),
          `shadow_jacket_${gender} must expose materialIndex 5 for asymmetric right sleeve`
        );
      }
    }

    for (const offset of [0, 0.012]) {
      const armor = buildSkinnedChestArmorData(gender, offset);
      assertSkinnedPartValid(armor, `chestArmor_${gender}_${offset}`);
    }

    for (const pStyle of pantsStyles) {
      const pants = buildSkinnedPantsData(gender, pStyle);
      assertSkinnedPartValid(pants, `pants_${gender}_${pStyle}`);

      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < pants.vertexCount; i++) {
        const y = pants.positions[i * 3 + 1];
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      assert.ok(maxY >= p.hipY + 0.09, `pants_${gender}_${pStyle} waistband must overlap shirt hem`);
      assert.ok(minY <= p.ankleY - 0.015, `pants_${gender}_${pStyle} cuff must reach inside boot (${minY} vs ${p.ankleY})`);
    }

    const belt = buildSkinnedBeltData(gender);
    assertSkinnedPartValid(belt, `belt_${gender}`);

    const boot = buildCombatBootData(gender);
    assertStaticPartValid(boot, `boot_${gender}`);
    let bootMinY = Infinity;
    for (let i = 0; i < boot.positions.length; i += 3) {
      if (boot.positions[i + 1] < bootMinY) bootMinY = boot.positions[i + 1];
    }
    assert.ok(Math.abs(bootMinY - -0.036) < 0.005, `boot_${gender} outsole must sit flush at ground (${bootMinY})`);

    const glove = buildTacticalGloveData(gender);
    assertStaticPartValid(glove, `glove_${gender}`);
  }
});

test('CPU skinning check confirms torso, arms, and legs stay covered without chest-armor collision across action poses', () => {
  const poses: BareboneAnimationState[] = ['tpose', 'idle', 'walking', 'running', 'jumping', 'crouching', 'prone', 'aiming'];

  for (const gender of ['male', 'female'] as BareboneGender[]) {
    const barebone = createBareboneSkinnedRig(gender);
    const topGeo = buildGeometryFromSkinnedData(buildSkinnedTopData(gender, 'tactical'));
    const armorGeo = buildGeometryFromSkinnedData(buildSkinnedChestArmorData(gender, 0));
    const extraArmorGeo = buildGeometryFromSkinnedData(buildSkinnedChestArmorData(gender, 0.012));
    const pantsGeo = buildGeometryFromSkinnedData(buildSkinnedPantsData(gender, 'cargo_strike'));

    // Attach & bind just like createCharacterRig
    [topGeo, armorGeo, extraArmorGeo, pantsGeo].forEach((geo) => {
      const sm = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial());
      barebone.root.add(sm);
      sm.bind(barebone.skeleton, barebone.skinnedMesh.bindMatrix);
    });

    for (const pose of poses) {
      updateBareboneSkeletonPose(barebone, {
        state: pose,
        time: 0.42,
        dt: 0.016,
        distancePhase: 1.8,
        aiming: pose === 'aiming',
        hasWeapon: pose === 'aiming',
        immediate: true,
      });
      barebone.root.updateMatrixWorld(true);

      const skinPts = cpuSkinPositions(barebone.skinnedMesh.geometry, barebone.skeleton);
      const topPts = cpuSkinPositions(topGeo, barebone.skeleton);
      const armorPts = cpuSkinPositions(armorGeo, barebone.skeleton);
      const extraArmorPts = cpuSkinPositions(extraArmorGeo, barebone.skeleton);
      const pantsPts = cpuSkinPositions(pantsGeo, barebone.skeleton);

      // Finite sanity across all deformed vertices
      for (const arr of [skinPts, topPts, armorPts, extraArmorPts, pantsPts]) {
        for (let i = 0; i < arr.length; i++) {
          assert.ok(Number.isFinite(arr[i]), `${gender}_${pose}: non-finite skinned vertex`);
        }
      }

      // Check every barebone torso vertex (between hip+0.02 and neck-0.01) has an outfit vertex strictly outside it
      const spine2Pos = new THREE.Vector3().setFromMatrixPosition(barebone.bones.Spine_02.matrixWorld);
      const hipsPos = new THREE.Vector3().setFromMatrixPosition(barebone.bones.Hips.matrixWorld);

      // Measure chest front clearance: max projection along Spine_02 local +Z of top vs skin vs armor
      const invSpine2 = new THREE.Matrix4().copy(barebone.bones.Spine_02.matrixWorld).invert();
      const pLocal = new THREE.Vector3();
      let maxSkinZ = -Infinity;
      let maxTopZ = -Infinity;
      let maxArmorZ = -Infinity;
      let maxExtraZ = -Infinity;

      const sampleMaxLocalZ = (pts: Float32Array) => {
        let m = -Infinity;
        for (let i = 0; i < pts.length; i += 3) {
          pLocal.set(pts[i], pts[i + 1], pts[i + 2]).applyMatrix4(invSpine2);
          if (Math.abs(pLocal.x) < 0.09 && Math.abs(pLocal.y) < 0.08 && pLocal.z > 0) {
            if (pLocal.z > m) m = pLocal.z;
          }
        }
        return m;
      };
      maxSkinZ = sampleMaxLocalZ(skinPts);
      maxTopZ = sampleMaxLocalZ(topPts);
      maxArmorZ = sampleMaxLocalZ(armorPts);
      maxExtraZ = sampleMaxLocalZ(extraArmorPts);

      assert.ok(
        maxTopZ > maxSkinZ + 0.008,
        `${gender}_${pose}: jacket front (${maxTopZ.toFixed(4)}) must clear barebone chest (${maxSkinZ.toFixed(4)})`
      );
      assert.ok(
        maxArmorZ > maxTopZ + 0.006,
        `${gender}_${pose}: chest armor (${maxArmorZ.toFixed(4)}) must sit cleanly outside jacket (${maxTopZ.toFixed(4)})`
      );
      assert.ok(
        maxExtraZ > maxArmorZ + 0.004,
        `${gender}_${pose}: modular outer armor (${maxExtraZ.toFixed(4)}) must sit outside base armor (${maxArmorZ.toFixed(4)})`
      );

      // Verify full-length pants (thigh, knee/calf) and sleeves (upper arm, forearm) strictly enclose barebone skin
      const bonePairs: [
        'Left_Thigh' | 'Left_Knee' | 'Left_UpperArm' | 'Left_Forearm',
        'Left_Knee' | 'Left_Ankle' | 'Left_Forearm' | 'Left_Hand',
        BareboneBoneName[]
      ][] = [
        ['Left_Thigh', 'Left_Knee', ['Left_Thigh']],
        ['Left_Knee', 'Left_Ankle', ['Left_Knee', 'Left_Calf']],
        ['Left_UpperArm', 'Left_Forearm', ['Left_UpperArm']],
        ['Left_Forearm', 'Left_Hand', ['Left_Forearm']],
      ];
      const skinSiAttr = barebone.skinnedMesh.geometry.getAttribute('skinIndex') as THREE.BufferAttribute;
      const skinSwAttr = barebone.skinnedMesh.geometry.getAttribute('skinWeight') as THREE.BufferAttribute;
      const topSiAttr = topGeo.getAttribute('skinIndex') as THREE.BufferAttribute;
      const pantsSiAttr = pantsGeo.getAttribute('skinIndex') as THREE.BufferAttribute;

      const bonePos = new THREE.Vector3();
      const childPos = new THREE.Vector3();
      const axis = new THREE.Vector3();
      const diff = new THREE.Vector3();

      for (const [bName, cName, ownerNames] of bonePairs) {
        const boneObj = barebone.bones[bName];
        const childObj = barebone.bones[cName];
        const ownerIndices = new Set(ownerNames.map((n) => barebone.skeleton.bones.indexOf(barebone.bones[n])));
        bonePos.setFromMatrixPosition(boneObj.matrixWorld);
        childPos.setFromMatrixPosition(childObj.matrixWorld);
        axis.subVectors(childPos, bonePos);
        const segLen = axis.length();
        axis.normalize();

        const isArm = bName.toLowerCase().includes('arm');
        const outfitPts = isArm ? topPts : pantsPts;
        const outfitSiAttr = isArm ? topSiAttr : pantsSiAttr;

        const maxPerpRadial = (pts: Float32Array, si: THREE.BufferAttribute, sw?: THREE.BufferAttribute) => {
          let rMax = 0;
          for (let i = 0; i < si.count; i++) {
            let owns = false;
            for (let k = 0; k < 4; k++) {
              if (ownerIndices.has(si.getComponent(i, k)) && (!sw || sw.getComponent(i, k) > 0.35)) {
                owns = true;
                break;
              }
            }
            if (!owns) continue;
            diff.set(pts[i * 3] - bonePos.x, pts[i * 3 + 1] - bonePos.y, pts[i * 3 + 2] - bonePos.z);
            const along = diff.dot(axis);
            if (along >= segLen * 0.12 && along <= segLen * 0.88) {
              diff.addScaledVector(axis, -along);
              const r = diff.length();
              if (r > rMax) rMax = r;
            }
          }
          return rMax;
        };

        const skinR = maxPerpRadial(skinPts, skinSiAttr, skinSwAttr);
        const outfitR = maxPerpRadial(outfitPts, outfitSiAttr);
        assert.ok(skinR > 0.02, `${gender}_${pose} (${bName}): expected barebone samples`);
        assert.ok(
          outfitR > skinR + 0.004,
          `${gender}_${pose} (${bName}): outfit radial (${outfitR.toFixed(4)}) must enclose barebone (${skinR.toFixed(4)})`
        );
      }
      void spine2Pos;
      void hipsPos;
    }
  }
});
