/**
 * C51 Build Size Delta & Budget Comparator (`keil-ai-loop`).
 * Pure Node ESM, zero external dependencies.
 */

const REGIONS = ['code', 'data', 'idata', 'xdata'];

function extractUsage(mapObj = {}) {
  const spaces = mapObj?.spaces;
  const pick = (key) => {
    if (spaces && spaces[key.toUpperCase()] && Number.isFinite(Number(spaces[key.toUpperCase()].usedBytes))) {
      return Number(spaces[key.toUpperCase()].usedBytes);
    }
    const v = mapObj?.[key] ?? mapObj?.[key.toUpperCase()] ?? 0;
    return Number.isFinite(Number(v)) ? Number(v) : 0;
  };
  return {
    code: pick('code'),
    data: pick('data'),
    idata: pick('idata'),
    xdata: pick('xdata'),
  };
}

/**
 * Compute byte & percentage deltas between two memory map summaries.
 */
export function diffMemoryMaps(prev, curr) {
  const a = extractUsage(prev);
  const b = extractUsage(curr);
  const deltas = {};
  for (const r of REGIONS) {
    const deltaBytes = b[r] - a[r];
    const deltaPct = a[r] > 0 ? Number(((deltaBytes / a[r]) * 100).toFixed(2)) : (b[r] > 0 ? 100 : 0);
    deltas[r] = { prev: a[r], curr: b[r], deltaBytes, deltaPct };
  }
  return { prev: a, curr: b, deltas };
}

/**
 * Check current memory usage against a byte budget `{ code?, data?, idata?, xdata? }`.
 */
export function checkMemoryBudget(curr, budget = {}) {
  const usage = extractUsage(curr);
  const violations = [];
  for (const r of REGIONS) {
    const limit = budget?.[r] ?? budget?.[r.toUpperCase()];
    if (limit === undefined || limit === null) continue;
    const maxBytes = Number(limit);
    if (Number.isFinite(maxBytes) && usage[r] > maxBytes) {
      violations.push({
        region: r,
        usedBytes: usage[r],
        budgetBytes: maxBytes,
        overByBytes: usage[r] - maxBytes,
      });
    }
  }
  return { ok: violations.length === 0, usage, violations };
}
