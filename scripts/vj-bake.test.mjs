import { describe, expect, it, vi } from 'vitest';
import { allGeneratorDefinitions, inlineCatalog } from '../src/synth/generators';
import { loadLibrary } from '../src/director/library';
import { varySceneDetails } from '../src/deck/variations';
import { sameTopology } from '../src/synth/transition';
import { bake } from './vj-bake.mjs';

describe('Director の生成物', () => {
  it('実行中のアプリなしで全 recipe を焼き、ブラウザ側のゲートに通す', () => {
    const output = bake(allGeneratorDefinitions());
    const warn = vi.fn();
    const { recipes, patches, plans } = loadLibrary(output, warn);
    expect(warn).not.toHaveBeenCalled();
    expect(recipes).toHaveLength(36);
    expect(recipes.filter((r) => r.director.safe).length).toBeGreaterThanOrEqual(3);
    expect(plans[0].durationMin).toBe(390);
    expect(plans[0].phases).toHaveLength(5);
    const unsafe = ['gate'];
    for (const base of patches.values()) {
      expect(base.operators.some((op) => unsafe.includes(op.generatorId))).toBe(false);
      const detail = varySceneDetails(base, 'test', inlineCatalog);
      expect(sameTopology(base, detail)).toBe(true);
      expect(detail.seed).toBe(base.seed);
      for (const op of detail.operators.filter((op) => op.generatorId === 'dropout')) {
        expect(detail.routes.some((r) => r.target === op.id + '.amount')).toBe(false);
      }
    }
  });

  it('generatorVersion 不一致は警告して該当 recipe だけ除外する', () => {
    const input = bake(allGeneratorDefinitions());
    const broken = input.recipes[0];
    broken.patch.operators[0].generatorVersion++;
    const warn = vi.fn();
    const { recipes, patches } = loadLibrary(input, warn);
    expect(warn).toHaveBeenCalledOnce();
    expect(recipes).toHaveLength(35);
    expect(patches.has(broken.name)).toBe(false);
  });
});
