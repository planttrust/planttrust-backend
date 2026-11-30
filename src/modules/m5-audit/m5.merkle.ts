import { sha256 } from './m5.hashing';

export interface MerkleTree {
  /** Levels run from the ordered leaves up to the single root node. */
  readonly levels: readonly (readonly string[])[];
}

export interface MerkleProofStep {
  readonly hash: string;
  /** The sibling's position relative to the node being verified. */
  readonly position: 'left' | 'right';
}

export interface MerkleProof {
  readonly leafIndex: number;
  readonly leafCount: number;
  /** Siblings in leaf-to-root order. */
  readonly steps: readonly MerkleProofStep[];
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

/** Hash the UTF-8 text of leftHex + rightHex, with no separator or hex decoding. */
function hashPair(left: string, right: string): string {
  return sha256(left + right);
}

export function buildMerkleTree(leafHashes: readonly string[]): MerkleTree {
  if (!Array.isArray(leafHashes)) throw new TypeError('Merkle leaves must be an array');
  if (leafHashes.length === 0) throw new RangeError('A Merkle tree needs at least one leaf');

  const leaves = [...leafHashes];
  if (!leaves.every(isHash)) throw new TypeError('Merkle leaves must be lowercase SHA-256 hashes');

  const levels = [leaves];
  let level = leaves;
  while (level.length > 1) {
    const parents: string[] = [];
    for (let index = 0; index < level.length; index += 2) {
      const left = level[index];
      parents.push(hashPair(left, level[index + 1] ?? left));
    }
    levels.push(parents);
    level = parents;
  }

  return { levels };
}

export function getMerkleRoot(tree: MerkleTree): string {
  const root = tree.levels.at(-1)?.[0];
  if (root === undefined) throw new RangeError('A Merkle tree needs at least one leaf');
  return root;
}

export function generateMerkleProof(tree: MerkleTree, leafIndex: number): MerkleProof {
  const leafCount = tree.levels[0]?.length ?? 0;
  if (!Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= leafCount) {
    throw new RangeError('Merkle leaf index is out of range');
  }

  const steps: MerkleProofStep[] = [];
  let index = leafIndex;
  for (const level of tree.levels.slice(0, -1)) {
    const position = index % 2 === 0 ? 'right' : 'left';
    const siblingIndex = position === 'right' ? index + 1 : index - 1;
    steps.push({ hash: level[siblingIndex] ?? level[index], position });
    index = Math.floor(index / 2);
  }

  return { leafIndex, leafCount, steps };
}

/**
 * Verify membership against a trusted root. Odd-node duplication means the root
 * alone cannot authenticate the exact leaf count. Use trusted batch metadata
 * when the exact count or index matters.
 */
export function verifyMerkleProof(leafHash: string, proof: unknown, expectedRoot: string): boolean {
  if (!isHash(leafHash) || !isHash(expectedRoot)) return false;
  if (
    typeof proof !== 'object' ||
    proof === null ||
    !('leafIndex' in proof) ||
    !('leafCount' in proof) ||
    !('steps' in proof)
  ) {
    return false;
  }

  const { leafIndex, leafCount, steps } = proof;
  if (
    typeof leafIndex !== 'number' ||
    !Number.isSafeInteger(leafIndex) ||
    typeof leafCount !== 'number' ||
    !Number.isSafeInteger(leafCount) ||
    leafIndex < 0 ||
    leafIndex >= leafCount ||
    !Array.isArray(steps)
  ) {
    return false;
  }

  let hash = leafHash;
  let index = leafIndex;
  let width = leafCount;
  for (const step of steps as readonly unknown[]) {
    const position = index % 2 === 0 ? 'right' : 'left';
    if (
      width === 1 ||
      typeof step !== 'object' ||
      step === null ||
      !('hash' in step) ||
      !isHash(step.hash) ||
      !('position' in step) ||
      step.position !== position
    ) {
      return false;
    }

    // With an unpaired final node, the sibling must be the node itself.
    if (position === 'right' && index + 1 === width && step.hash !== hash) return false;

    hash = position === 'right' ? hashPair(hash, step.hash) : hashPair(step.hash, hash);
    index = Math.floor(index / 2);
    width = Math.ceil(width / 2);
  }

  return width === 1 && hash === expectedRoot;
}
