export type ProjectAmounts = {
  contract_value_minor: number | null;
  billed_minor: number;
  payments_minor: number;
  costs_minor: number;
};

export const projectAmountsSql = `
  contract.amount_minor AS contract_value_minor,
  COALESCE(totals.billed_minor, 0) AS billed_minor,
  COALESCE(totals.payments_minor, 0) AS payments_minor,
  COALESCE(totals.costs_minor, 0) AS costs_minor
`;

export const projectAmountsJoins = `
  LEFT JOIN project_contract_values AS contract ON contract.project_id = projects.id
  LEFT JOIN project_financial_totals AS totals ON totals.project_id = projects.id
`;

export function projectFinancialSummary(row: ProjectAmounts) {
  return {
    available: true,
    contractValueMinor: row.contract_value_minor,
    billedMinor: row.billed_minor,
    paymentsMinor: row.payments_minor,
    outstandingMinor: row.billed_minor - row.payments_minor,
    costsMinor: row.costs_minor,
  };
}

export async function projectFinancialSources(db: D1Database, projectId: string) {
  const [contract, sources] = await db.batch([
    db.prepare(`
      SELECT amount_minor AS amountMinor, evidence_reference AS evidenceReference
      FROM project_contract_values WHERE project_id = ?
    `).bind(projectId),
    db.prepare(`
      SELECT journal_id AS journalId, kind, amount_minor AS amountMinor,
        effective_date AS effectiveDate, evidence_reference AS evidenceReference,
        allocation_basis AS allocationBasis
      FROM project_financial_sources WHERE project_id = ? ORDER BY effective_date, journal_id
    `).bind(projectId),
  ]);
  return { contract: contract.results[0] ?? null, sources: sources.results };
}

export function parseSharedCost(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const body = value as { basis?: unknown; shares?: unknown };
  const basis = typeof body.basis === "string" ? body.basis.trim() : "";
  if (!basis || basis.length > 1000 || !Array.isArray(body.shares) || body.shares.length < 2 || body.shares.length > 50) return null;

  const shares: Array<{ projectId: string; amountMinor: number }> = [];
  const ids = new Set<string>();
  let totalMinor = 0;
  for (const item of body.shares) {
    if (!item || typeof item.projectId !== "string" || !item.projectId || ids.has(item.projectId) ||
        !Number.isSafeInteger(item.amountMinor) || item.amountMinor <= 0) return null;
    ids.add(item.projectId);
    shares.push({ projectId: item.projectId, amountMinor: item.amountMinor });
    totalMinor += item.amountMinor;
  }
  return Number.isSafeInteger(totalMinor) ? { basis, shares, totalMinor } : null;
}
