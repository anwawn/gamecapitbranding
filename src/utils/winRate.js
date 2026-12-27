/**
 * Shared dynamic win-rate & effective weight formula (mirrors gas/Code.gs).
 * effectiveWeight = base_weight * stockFactor * tierFactor
 */

export function computePrizeWeights(prizes = [], gameplay = {}) {
  const noWinWeight = Math.max(0, Number(gameplay.no_win_weight ?? 55));

  const rows = (Array.isArray(prizes) ? prizes : []).map((prize) => {
    const active = prize.active === true || prize.active === 'true' || prize.active === 'TRUE';
    const dailyStock = Math.max(1, Number(prize.daily_stock) || 1);
    const remaining = Math.max(0, Number(prize.remaining_today) || 0);
    const valueTier = Math.max(1, Math.min(5, Number(prize.value_tier) || 1));
    const baseWeight = Math.max(0, Number(prize.base_weight) || 0);

    const eligible = active && remaining > 0 && baseWeight > 0;
    const stockFactor = eligible ? Math.max(0, remaining / dailyStock) : 0;
    const tierFactor = 1 / Math.max(1, valueTier);
    const effectiveWeight = eligible ? baseWeight * stockFactor * tierFactor : 0;

    return {
      ...prize,
      active,
      daily_stock: dailyStock,
      remaining_today: remaining,
      value_tier: valueTier,
      base_weight: baseWeight,
      eligible,
      stockFactor,
      tierFactor,
      effectiveWeight,
      probability: 0,
    };
  });

  const totalPrizeWeight = rows.reduce((sum, r) => sum + r.effectiveWeight, 0);
  const grandTotal = totalPrizeWeight + noWinWeight;

  for (const row of rows) {
    row.probability = grandTotal > 0 ? row.effectiveWeight / grandTotal : 0;
  }

  return {
    rows,
    totalPrizeWeight,
    noWinWeight,
    grandTotal,
    winChance: grandTotal > 0 ? totalPrizeWeight / grandTotal : 0,
    loseChance: grandTotal > 0 ? noWinWeight / grandTotal : 1,
  };
}

export function rollWeightedPrize(prizes, gameplay, stats = {}) {
  const { winsToday = 0, lastWinTimestamp = 0 } = stats;
  const globalCap = Number(gameplay.global_win_cap ?? 0);
  const cooldownSec = Math.max(0, Number(gameplay.cooldown_sec ?? 0));

  if (globalCap > 0 && winsToday >= globalCap) {
    return {
      won: false,
      prize: null,
      reason: 'global_win_cap_reached',
      roll: null,
    };
  }

  if (cooldownSec > 0 && lastWinTimestamp > 0) {
    const elapsed = (Date.now() - lastWinTimestamp) / 1000;
    if (elapsed < cooldownSec) {
      return {
        won: false,
        prize: null,
        reason: 'cooldown_active',
        cooldown_remaining: Math.ceil(cooldownSec - elapsed),
        roll: null,
      };
    }
  }

  const calc = computePrizeWeights(prizes, gameplay);
  if (calc.totalPrizeWeight <= 0 || calc.grandTotal <= 0) {
    return {
      won: false,
      prize: null,
      reason: 'no_eligible_prizes',
      roll: null,
    };
  }

  const roll = Math.random() * calc.grandTotal;
  let cursor = 0;
  for (const row of calc.rows) {
    if (!row.eligible) continue;
    cursor += row.effectiveWeight;
    if (roll < cursor) {
      return {
        won: true,
        prize: {
          prize_id: row.prize_id,
          name: row.name,
          image_url: row.image_url || '',
          value_tier: row.value_tier,
        },
        reason: 'weighted_win',
        roll: Number(roll.toFixed(4)),
        effective_weight: Number(row.effectiveWeight.toFixed(4)),
      };
    }
  }

  return {
    won: false,
    prize: null,
    reason: 'no_win_roll',
    roll: Number(roll.toFixed(4)),
  };
}
