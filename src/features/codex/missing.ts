import { featureList } from '../../game/features';
import { registry } from '../../game/registry';

/**
 * G11 · Completeness: every `FeatureDef.ids` id that has no Codex entry (Z11's health check fails a merge for the
 * same reason). An entry covers an id when its id is the same or extends it with a non-digit ("V01-wrecks", "R01b").
 */
export interface MissingId {
  id: string;
  feature: string;
}

export function missingIds(): MissingId[] {
  const ids = registry.codex().map((e) => e.id);
  const out: MissingId[] = [];
  for (const f of featureList()) {
    for (const id of f.ids ?? []) {
      const ok = ids.some((e) => e === id || (e.startsWith(id) && e.length > id.length && !/\d/.test(e[id.length])));
      if (!ok) out.push({ id, feature: f.name });
    }
  }
  return out;
}
