import { describe, expect, it } from 'vitest';
import { planFolder } from '../src/engine/conflicts.js';
import type { ScannedFile } from '../src/engine/scan.js';

const src = (name: string, sizeBytes: number): ScannedFile => ({ sourceNodeId: `${name}${sizeBytes}`, sourcePath: name, name, dirs: [], sizeBytes });
const old = (id: string, name: string, size: number, isFolder = false) => ({ id, name, path: name, size, isFolder });

describe('planFolder', () => {
  it('skip: one existing copy answers for one source file only', () => {
    const plan = planFolder([src('a', 1), src('a', 2)], [old('x', 'a', 2)], 'skip');
    expect(plan.map((p) => p.skipReason)).toEqual([undefined, 'already exists']);
  });
  it('skip: another letter case is another file', () => {
    expect(planFolder([src('a', 1)], [old('x', 'A', 1)], 'skip')[0]!.skipReason).toBeUndefined();
  });
  it('skip_if_same_size: copies when the size differs', () => {
    const plan = planFolder([src('a', 1), src('b', 2)], [old('x', 'a', 9), old('y', 'b', 2)], 'skip_if_same_size');
    expect(plan.map((p) => p.skipReason)).toEqual([undefined, 'already exists (same size)']);
  });
  it('overwrite: pairs old files one to one, leftovers with the last, never folders', () => {
    const plan = planFolder(
      [src('a', 1), src('a', 2), src('n', 1)],
      [old('x', 'a', 2), old('y', 'a', 7), old('z', 'a', 8), old('d', 'n', 0, true)],
      'overwrite',
    );
    expect(plan.map((p) => p.replaces)).toEqual([['y'], ['x', 'z'], []]);
  });
  it('rename: unique among existing files and each other', () => {
    const plan = planFolder([src('a.txt', 1), src('a.txt', 2)], [old('x', 'A.txt', 1)], 'rename');
    expect(plan.map((p) => p.destName)).toEqual(['a (1).txt', 'a (2).txt']);
  });
});
