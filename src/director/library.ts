import * as v from 'valibot';
import { gatePatchProposal } from '../synth/apply';
import { createCatalog } from '../synth/catalog';
import { allGeneratorDefinitions } from '../synth/generators';
import type { VisualPatch } from '../synth/types';
import { entrySchema, planSchema, type Plan, type Recipe } from './schema';

export interface Library {
  recipes: Recipe[];
  patches: Map<string, VisualPatch>;
  plans: Plan[];
}

const catalog = createCatalog(allGeneratorDefinitions());
const fileSchema = v.object({ recipes: v.array(v.unknown()), plans: v.array(v.unknown()) });

/** 古い生成物が混ざっても、不正な一枚のために他の候補を止めない。 */
export function loadLibrary(input: unknown, warn = console.warn): Library {
  const data = v.parse(fileSchema, input);
  const recipes: Recipe[] = [];
  const patches = new Map<string, VisualPatch>();
  const plans: Plan[] = [];
  for (const raw of data.recipes) {
    const entry = v.safeParse(entrySchema, raw);
    if (!entry.success) {
      warn('Director の候補を除外しました', entry.issues);
      continue;
    }
    const { name, director, patch } = entry.output;
    const gated = gatePatchProposal(patch, catalog);
    if (!gated.ok || !gated.patch) {
      warn(`Director から ${name} を除外しました`, gated.issues);
      continue;
    }
    // gate は無音で閉じたままになり得る。dropout.amount への正の変調も
    // 音で画を削る。手動用の原本に触れず、無人用の構成だけを再検証する。
    const base = gated.patch;
    const operators = base.operators.filter((op) => op.generatorId !== 'gate');
    const routes = base.routes.filter((route) => {
      const [id, param] = route.target.split('.');
      const op = operators.find((o) => o.id === id);
      return op && !(op.generatorId === 'dropout' && param === 'amount');
    });
    const result = gatePatchProposal({ ...base, operators, routes }, catalog);
    if (!result.ok || !result.patch) {
      warn(`Director から ${name} を除外しました`, result.issues);
      continue;
    }
    recipes.push({ name, director });
    patches.set(name, result.patch);
  }
  for (const raw of data.plans) {
    const plan = v.safeParse(planSchema, raw);
    if (plan.success) plans.push(plan.output);
    else warn('Director の台本を除外しました', plan.issues);
  }
  return { recipes, patches, plans };
}
