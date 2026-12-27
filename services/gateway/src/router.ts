import {
  MODEL_CATALOG,
  findModelPricing,
  isKnownModel,
  type RouteTarget,
  type RoutingPolicy,
  type RoutingStrategy,
  type Team,
} from '@tomato/shared';
import type { ProviderAdapter } from '@tomato/providers';

export interface RoutePlan {
  requestedModel: string;
  strategy: RoutingStrategy;
  targets: RouteTarget[];
  abVariant: 'A' | 'B' | null;
}

export function sortCatalogByStrategy(strategy: RoutingStrategy): RouteTarget[] {
  const copy = MODEL_CATALOG.slice();
  copy.sort((a, b) => {
    if (strategy === 'fastest') {
      return a.speedTier - b.speedTier || a.inputUsdPer1M - b.inputUsdPer1M;
    }
    if (strategy === 'best_quality') {
      return a.qualityTier - b.qualityTier || a.speedTier - b.speedTier;
    }
    // cheapest
    return a.inputUsdPer1M + a.outputUsdPer1M - (b.inputUsdPer1M + b.outputUsdPer1M);
  });
  return copy.map((m, idx) => ({ provider: m.provider, model: m.model, priority: idx + 1 }));
}

export function buildRoutePlan(opts: {
  requestedModel: string | undefined;
  team: Team;
  policy: RoutingPolicy | null;
  providers: Map<string, ProviderAdapter>;
  abOverride?: 'A' | 'B' | null;
}): RoutePlan {
  const requested = (opts.requestedModel ?? 'auto').trim() || 'auto';
  const strategy: RoutingStrategy = opts.policy?.strategy ?? opts.team.routingStrategy ?? 'cheapest';
  const available = (t: RouteTarget) => opts.providers.has(t.provider);

  const ordered: RouteTarget[] = [];
  const seen = new Set<string>();
  const pushUnique = (t: RouteTarget) => {
    const key = `${t.provider}:${t.model}`;
    if (seen.has(key) || !available(t)) return;
    seen.add(key);
    ordered.push(t);
  };

  let abVariant: 'A' | 'B' | null = null;

  // 1. Check explicit known model first (unless "auto" or unknown model)
  if (requested !== 'auto' && isKnownModel(requested)) {
    const pricing = findModelPricing(requested);
    if (pricing && opts.providers.has(pricing.provider)) {
      pushUnique({ provider: pricing.provider, model: pricing.model, priority: 0 });
    }
  } else if (opts.team.abEnabled && opts.team.abVariantAModel && opts.team.abVariantBModel) {
    // 2. A/B experiment split for unknown/"auto" traffic
    const pickB = opts.abOverride ? opts.abOverride === 'B' : Math.random() < opts.team.abSplitRatio;
    abVariant = pickB ? 'B' : 'A';
    const chosenModel = pickB ? opts.team.abVariantBModel : opts.team.abVariantAModel;
    const pricing = findModelPricing(chosenModel);
    if (pricing && opts.providers.has(pricing.provider)) {
      pushUnique({ provider: pricing.provider, model: pricing.model, priority: 0 });
    }
  }

  // 3. Policy targets (in priority order)
  if (opts.policy?.targets) {
    const sorted = opts.policy.targets.slice().sort((a, b) => a.priority - b.priority);
    for (const t of sorted) pushUnique(t);
  }

  // 4. Full strategy-sorted catalog as guaranteed fallback pool
  for (const t of sortCatalogByStrategy(strategy)) {
    pushUnique(t);
  }

  return { requestedModel: requested, strategy, targets: ordered, abVariant };
}

export function parseChaosHeader(headerVal: string | string[] | undefined): { failProvider: string | null } {
  if (!headerVal) return { failProvider: null };
  const raw = Array.isArray(headerVal) ? headerVal.join(',') : headerVal;
  const match = raw.match(/fail-provider\s*=\s*([a-zA-Z0-9_-]+)/i);
  return { failProvider: match ? match[1].toLowerCase() : null };
}
