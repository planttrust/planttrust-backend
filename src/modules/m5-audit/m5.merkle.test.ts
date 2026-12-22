import { describe, expect, it } from 'vitest';
import {
  buildMerkleTree,
  generateMerkleProof,
  getMerkleRoot,
  verifyMerkleProof,
} from './m5.merkle';

const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const c = 'c'.repeat(64);
const d = 'd'.repeat(64);
const e = 'e'.repeat(64);
const ab = 'fa0dafbf43f1f551e536353e9d1a942a8e86e41a0b58dfeaf264ef217f6b862a';
const cc = 'e5dc28d67309c1f3b41b160e5e06c7881007cde8f74949c9cf6c890ad1bdd032';

describe('Merkle trees', () => {
  it('matches known roots for two and four leaves', () => {
    expect(getMerkleRoot(buildMerkleTree([a, b]))).toBe(ab);
    expect(getMerkleRoot(buildMerkleTree([a, b, c, d]))).toBe(
      '05a6d4566f0f17d31a6db0d9f7fad315ca3106d00e3f691a42fd92628d1293df',
    );
  });

  it('matches a known odd root and duplicates the last leaf in its proof', () => {
    const tree = buildMerkleTree([a, b, c]);

    expect(tree.levels[1]).toEqual([ab, cc]);
    expect(getMerkleRoot(tree)).toBe(
      'f372961e0178fea099eb05057b8b6a363a21f7ee2456e6e17a8f92990d01d1f9',
    );
    expect(generateMerkleProof(tree, 2)).toEqual({
      leafIndex: 2,
      leafCount: 3,
      steps: [
        { hash: c, position: 'right' },
        { hash: ab, position: 'left' },
      ],
    });
  });

  it('duplicates unpaired nodes at more than one level', () => {
    const tree = buildMerkleTree([a, b, c, d, e]);
    const proof = generateMerkleProof(tree, 4);

    expect(tree.levels.map((level) => level.length)).toEqual([5, 3, 2, 1]);
    expect(proof.steps.slice(0, 2)).toEqual([
      { hash: e, position: 'right' },
      { hash: tree.levels[1][2], position: 'right' },
    ]);
    expect(verifyMerkleProof(e, proof, getMerkleRoot(tree))).toBe(true);
  });

  it('uses the original hash as a single-leaf root and generates an empty path', () => {
    const tree = buildMerkleTree([a]);
    const proof = generateMerkleProof(tree, 0);

    expect(getMerkleRoot(tree)).toBe(a);
    expect(proof).toEqual({ leafIndex: 0, leafCount: 1, steps: [] });
    expect(verifyMerkleProof(a, proof, a)).toBe(true);
    expect(verifyMerkleProof(b, proof, a)).toBe(false);
  });

  it('preserves order and builds a deterministic root without mutating the input', () => {
    const leaves = Object.freeze([c, a, b]);
    const tree = buildMerkleTree(leaves);

    expect(tree.levels[0]).toEqual([c, a, b]);
    expect(tree.levels[0]).not.toBe(leaves);
    expect(getMerkleRoot(tree)).toBe(getMerkleRoot(buildMerkleTree([c, a, b])));
    expect(getMerkleRoot(tree)).not.toBe(getMerkleRoot(buildMerkleTree([a, c, b])));
  });

  it('generates index-specific proofs for duplicate leaf hashes', () => {
    const tree = buildMerkleTree([a, a, b, a]);
    const root = getMerkleRoot(tree);
    const proofs = [0, 1, 3].map((index) => generateMerkleProof(tree, index));

    expect(proofs.map((proof) => proof.steps[0].position)).toEqual(['right', 'left', 'left']);
    expect(proofs[0]).not.toEqual(proofs[1]);
    expect(proofs[1]).not.toEqual(proofs[2]);
    expect(proofs.every((proof) => verifyMerkleProof(a, proof, root))).toBe(true);
    expect(verifyMerkleProof(a, { ...proofs[0], leafIndex: 1 }, root)).toBe(false);
  });

  it.each([2, 3, 4, 5, 6, 9])('verifies every leaf of a %i-leaf tree', (count) => {
    const leaves = Array.from({ length: count }, (_, index) => index.toString(16).repeat(64));
    const tree = buildMerkleTree(leaves);
    const root = getMerkleRoot(tree);

    leaves.forEach((leaf, index) => {
      expect(verifyMerkleProof(leaf, generateMerkleProof(tree, index), root)).toBe(true);
    });
  });

  it('rejects empty trees and non-array input', () => {
    expect(() => buildMerkleTree([])).toThrow(RangeError);
    expect(() => getMerkleRoot({ levels: [] })).toThrow(RangeError);
    expect(() => buildMerkleTree(null as unknown as readonly string[])).toThrow(TypeError);
  });

  it.each(['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), a + '\n'])(
    'rejects invalid leaf hash %j',
    (invalid) => {
      expect(() => buildMerkleTree([a, invalid])).toThrow(TypeError);
    },
  );

  it('rejects sparse leaves', () => {
    expect(() => buildMerkleTree(new Array<string>(1))).toThrow(TypeError);
  });

  it.each([-1, 3, 0.5, NaN, Infinity])('rejects invalid leaf index %s', (index) => {
    expect(() => generateMerkleProof(buildMerkleTree([a, b, c]), index)).toThrow(RangeError);
  });
});

describe('Merkle proof verification', () => {
  const tree = buildMerkleTree([a, b, c]);
  const proof = generateMerkleProof(tree, 0);
  const root = getMerkleRoot(tree);

  it('rejects a changed leaf or expected root', () => {
    expect(verifyMerkleProof(b, proof, root)).toBe(false);
    expect(verifyMerkleProof(a, proof, d)).toBe(false);
    expect(verifyMerkleProof('bad', proof, root)).toBe(false);
    expect(verifyMerkleProof(a, proof, root.toUpperCase())).toBe(false);
  });

  it('rejects a changed sibling hash or position', () => {
    const [, higherStep] = proof.steps;
    const changedHash = { ...proof, steps: [{ hash: d, position: 'right' }, higherStep] };
    const changedPosition = { ...proof, steps: [{ hash: b, position: 'left' }, higherStep] };

    expect(verifyMerkleProof(a, changedHash, root)).toBe(false);
    expect(verifyMerkleProof(a, changedPosition, root)).toBe(false);
  });

  it('rejects an odd-node proof that pairs the last leaf with a different hash', () => {
    const lastProof = generateMerkleProof(tree, 2);
    const changedLastProof = {
      ...lastProof,
      steps: [{ hash: d, position: 'right' }, lastProof.steps[1]],
    };
    // Relabeling a valid four-leaf proof as an odd three-leaf proof must also fail.
    const evenTree = buildMerkleTree([a, b, c, d]);

    expect(verifyMerkleProof(c, changedLastProof, root)).toBe(false);
    expect(verifyMerkleProof(c, changedLastProof, getMerkleRoot(evenTree))).toBe(false);
  });

  it.each([
    null,
    [],
    { leafCount: 3, steps: proof.steps },
    { ...proof, leafCount: 0 },
    { ...proof, leafCount: 3.5 },
    { ...proof, leafCount: Number.MAX_SAFE_INTEGER + 1 },
    { ...proof, leafIndex: 3 },
    { ...proof, leafIndex: '0' },
    { ...proof, steps: null },
    { ...proof, steps: [] },
    { ...proof, steps: [proof.steps[0]] },
    { ...proof, steps: [...proof.steps, proof.steps[0]] },
    { ...proof, steps: [...proof.steps].reverse() },
    { ...proof, steps: [null, proof.steps[1]] },
    { ...proof, steps: [{ hash: 'bad', position: 'right' }, proof.steps[1]] },
    { ...proof, steps: [{ hash: b, position: 'up' }, proof.steps[1]] },
    { ...proof, steps: new Array<unknown>(2) },
  ])('rejects malformed proof %#', (invalid) => {
    expect(verifyMerkleProof(a, invalid, root)).toBe(false);
  });
});
