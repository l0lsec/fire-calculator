// Household data -> EngineInput (BUILD_PLAN section 3 data flow). Problems
// that would make the plan silently wrong (no people, no spending, a debt with
// no interest rate) are returned as issues instead of guessed.
import {
  type Db,
  getSpendingProfile,
  type HouseholdScope,
  listAccounts,
  listCategoryRules,
  listContributionStreams,
  listDebts,
  listIncomeStreams,
  listItems,
  listOverrides,
  listPeople,
  listTransactions,
} from "@fire/db";
import {
  type Debt,
  type EngineInput,
  type EngineInputDraft,
  MinPaymentRule,
  monthIndex,
  parseEngineInput,
} from "@fire/engine/core";
import { type PlanResult, runPlan } from "@fire/engine/levels";
import { type AnnualSpending, deriveSpending, spendingWindow } from "@fire/spending";
import { ZodError } from "zod";
import { loadScenario, readScenario, type Scenario, type ScenarioRow } from "../scenarios";
import { todayISO } from "../today";

interface Ctx {
  db: Db;
  scope: HouseholdScope;
}

export type IssueCode = "no-people" | "no-spending" | "unknown-apr" | "invalid";
export interface SnapshotIssue {
  code: IssueCode;
  message: string;
  ref?: string;
}

export interface HouseholdData {
  people: Awaited<ReturnType<typeof listPeople>>;
  accounts: Awaited<ReturnType<typeof listAccounts>>;
  debts: Awaited<ReturnType<typeof listDebts>>;
  income: Awaited<ReturnType<typeof listIncomeStreams>>;
  contributions: Awaited<ReturnType<typeof listContributionStreams>>;
  spendingProfile: Awaited<ReturnType<typeof getSpendingProfile>>;
  derivedSpending: AnnualSpending | null;
  /** The spending figure the plan actually uses (see effectiveSpendingSource). */
  spendingSource: "manual" | "plaid";
  /** Take-home pay measured from connected accounts (null when nothing is connected). */
  measuredIncome: MeasuredIncome | null;
  /** "measured" when the plan uses measuredIncome as take-home pay (see effectiveIncomeSource). */
  incomeSource: "measured" | "manual";
  /** Everything measured from connected accounts, used or not (its transactions open the measured figures). */
  measured: AnnualSpending | null;
}

export interface MeasuredIncome {
  annualCents: number;
  businessAnnualCents: number;
  sources: AnnualSpending["incomeSources"];
}

/** Measured take-home pay per month, in whole cents (what the plan and an export both use). */
export const measuredMonthlyCents = (m: MeasuredIncome) => Math.round(m.annualCents / 12);

/** The engine income stream that stands for measured take-home pay. */
export const MEASURED_INCOME_ID = "measured-take-home";
/** The engine income stream for a business's measured profit, when the business is left out of FI. */
export const BUSINESS_PROFIT_ID = "measured-business-profit";
/** The retirement adjustment that ends a business's yearly loss at retirement. */
export const BUSINESS_LOSS_ID = "business-loss-stops";

/**
 * The business part of measured spending and income, in dollars a year, when the
 * household chose to leave its business out of the FI number (and the plan uses
 * measured spending). Null otherwise. `net` is income minus costs: a profit is
 * counted as pay while working, a loss as spending while working; both stop at
 * retirement, so neither is in the FI number.
 */
export interface BusinessSplit {
  costs: number;
  essential: number;
  income: number;
  net: number;
  /** Personal spending (measured living spending without the business). */
  personal: number;
  personalEssential: number;
}

export function businessSplit(
  data: Pick<HouseholdData, "spendingProfile" | "derivedSpending" | "spendingSource">,
): BusinessSplit | null {
  const d = data.derivedSpending;
  if (!data.spendingProfile?.excludeBusiness || data.spendingSource !== "plaid" || !d) return null;
  if (d.businessCents === 0 && d.businessIncomeCents === 0) return null;
  const costs = d.businessCents / 100;
  const income = d.businessIncomeCents / 100;
  return {
    costs,
    essential: d.businessEssentialCents / 100,
    income,
    net: income - costs,
    personal: (d.livingCents - d.businessCents) / 100,
    personalEssential: (d.livingEssentialCents - d.businessEssentialCents) / 100,
  };
}

/**
 * Measured take-home pay is used whenever connected accounts show income,
 * unless the user entered their own take-home pay, which replaces it. Other
 * income they enter (a pension, Social Security, pay that lands in an account
 * that is not connected) is added on top either way.
 */
export function effectiveIncomeSource(
  income: HouseholdData["income"],
  measured: MeasuredIncome | null,
): "measured" | "manual" {
  if (!measured || measured.annualCents <= 0) return "manual";
  return income.some((s) => s.kind === "takeHome") ? "manual" : "measured";
}

type Profile = HouseholdData["spendingProfile"];

/** True unless the user chose their own estimate and entered one, so measured spending is worth deriving. */
const wantsMeasured = (p: Profile) => p?.source === "plaid" || (p?.manualAnnualCents ?? 0) <= 0;

/** Any account from a bank link or the iPhone companion, i.e. one whose transactions can measure spending. */
export const hasConnectedAccounts = (data: Pick<HouseholdData, "accounts">) =>
  data.accounts.some((a) => a.source !== "manual");

/**
 * Measured spending from connected accounts is the default: it is used whenever there is any,
 * unless the user explicitly chose their own estimate and entered a figure.
 */
export function effectiveSpendingSource(p: Profile, derived: AnnualSpending | null): "manual" | "plaid" {
  if (!derived || derived.livingCents <= 0) return "manual";
  return wantsMeasured(p) ? "plaid" : "manual";
}

export { todayISO } from "../today";

export async function deriveHouseholdSpending(ctx: Ctx, asOf: string, debts?: HouseholdData["debts"]) {
  const win = spendingWindow(asOf);
  const [accounts, transactions, overrides, rules, debtRows, items] = await Promise.all([
    listAccounts(ctx.db, ctx.scope, { includeArchived: true }),
    listTransactions(ctx.db, ctx.scope, win.start, win.end),
    listOverrides(ctx.db, ctx.scope),
    listCategoryRules(ctx.db, ctx.scope),
    debts ? Promise.resolve(debts) : listDebts(ctx.db, ctx.scope),
    listItems(ctx.db, ctx.scope),
  ]);
  const institution = new Map(items.map((i) => [i.id, i.institutionName]));
  return deriveSpending({
    asOf,
    accounts: accounts.map((a) => ({
      id: a.id,
      type: a.type,
      subtype: a.subtype,
      name: a.name,
      mask: a.mask,
      institution: a.itemId ? (institution.get(a.itemId) ?? null) : null,
      business: a.business,
    })),
    transactions: transactions.map((t) => ({
      id: t.id,
      accountId: t.accountId,
      date: t.postedDate,
      amountCents: t.amountCents,
      name: t.name,
      merchant: t.merchant,
      pfcPrimary: t.pfcPrimary,
      pfcDetailed: t.pfcDetailed,
      pending: t.pending,
    })),
    overrides: overrides.map((o) => ({
      transactionId: o.transactionId,
      class: o.class,
      essential: o.essential,
      oneTime: o.oneTime,
      amortizeYears: o.amortizeYears,
    })),
    rules: rules.map((r) => ({ pfcDetailed: r.pfcDetailed, class: r.class, essential: r.essential })),
    mortgages: debtRows
      .filter((d) => d.kind === "mortgage" && d.escrowMonthlyCents > 0)
      .map((d) => ({ debtId: d.id, escrowMonthlyCents: d.escrowMonthlyCents })),
  });
}

export async function loadHousehold(ctx: Ctx, asOf: string): Promise<HouseholdData> {
  const [people, accounts, debts, income, contributions, spendingProfile] = await Promise.all([
    listPeople(ctx.db, ctx.scope),
    listAccounts(ctx.db, ctx.scope),
    listDebts(ctx.db, ctx.scope),
    listIncomeStreams(ctx.db, ctx.scope),
    listContributionStreams(ctx.db, ctx.scope),
    getSpendingProfile(ctx.db, ctx.scope),
  ]);
  const connected = hasConnectedAccounts({ accounts });
  const derived =
    wantsMeasured(spendingProfile) || connected ? await deriveHouseholdSpending(ctx, asOf, debts) : null;
  const derivedSpending = wantsMeasured(spendingProfile) ? derived : null;
  const measuredIncome: MeasuredIncome | null =
    connected && derived
      ? {
          annualCents: derived.incomeCents,
          businessAnnualCents: derived.businessIncomeCents,
          sources: derived.incomeSources,
        }
      : null;
  return {
    people,
    accounts,
    debts,
    income,
    contributions,
    spendingProfile,
    derivedSpending,
    spendingSource: effectiveSpendingSource(spendingProfile, derivedSpending),
    measuredIncome,
    incomeSource: effectiveIncomeSource(income, measuredIncome),
    measured: derived,
  };
}

/** Annual living spending (excluding escrow, which comes from mortgages) and its essential share, in dollars. */
export function spendingBasis(
  data: HouseholdData,
  scenario: Scenario,
): { annual: number; essential: number; source: "manual" | "plaid" } {
  let annual: number;
  let essential: number;
  const source = data.spendingSource;
  const biz = businessSplit(data);
  if (biz) {
    // Personal spending, plus the business's loss while working (it stops at retirement).
    annual = biz.personal + Math.max(0, -biz.net);
    essential = biz.personalEssential;
  } else if (source === "plaid" && data.derivedSpending) {
    annual = data.derivedSpending.livingCents / 100;
    essential = data.derivedSpending.livingEssentialCents / 100;
  } else {
    annual = (data.spendingProfile?.manualAnnualCents ?? 0) / 100;
    essential = (data.spendingProfile?.manualEssentialCents ?? 0) / 100;
  }
  if (scenario.spendingOverrideCents !== null && scenario.spendingOverrideCents !== undefined) {
    const ratio = annual > 0 ? essential / annual : 0.6;
    annual = scenario.spendingOverrideCents / 100;
    essential = annual * ratio;
  }
  return { annual: Math.max(0, annual), essential: Math.max(0, Math.min(essential, annual)), source };
}

/** Debt rows -> engine debts. A debt with no known rate is an issue, never a 0% loan. */
export function toEngineDebts(rows: HouseholdData["debts"]): { debts: Debt[]; issues: SnapshotIssue[] } {
  const issues: SnapshotIssue[] = [];
  const debts: Debt[] = [];
  for (const d of rows) {
    if (d.balanceCents <= 0) continue;
    if (d.apr === null) {
      issues.push({ code: "unknown-apr", message: `Add the interest rate for ${d.name}.`, ref: d.id });
      continue;
    }
    const rule = MinPaymentRule.safeParse(d.minPaymentRule);
    debts.push({
      id: d.id,
      name: d.name,
      kind: d.kind,
      balance: d.balanceCents / 100,
      apr: d.apr,
      minPayment: rule.success ? rule.data : { type: "fixed", amount: 0 },
      ...(d.promoApr !== null && d.promoEndsMonth !== null
        ? { promo: { apr: d.promoApr, endsMonth: d.promoEndsMonth } }
        : {}),
      escrowMonthly: d.escrowMonthlyCents / 100,
    });
  }

  return { debts, issues };
}

export function buildEngineInput(
  data: HouseholdData,
  scenario: Scenario,
  asOf: string,
): { input: EngineInput | null; issues: SnapshotIssue[] } {
  const issues: SnapshotIssue[] = [];
  if (data.people.length === 0) {
    issues.push({ code: "no-people", message: "Add your birth month so the plan knows your age." });
  }
  const spend = spendingBasis(data, scenario);
  if (spend.annual <= 0) {
    issues.push({
      code: "no-spending",
      message: hasConnectedAccounts(data)
        ? "Your connected accounts show no spending in the last 12 months yet. Enter an estimate for now."
        : "Enter your annual spending, or connect accounts to measure it.",
    });
  }

  const { debts, issues: debtIssues } = toEngineDebts(data.debts);
  const biz = businessSplit(data);
  const measuredPay = data.incomeSource === "measured" && data.measuredIncome && data.people[0];
  issues.push(...debtIssues);

  if (issues.some((i) => i.code === "no-people" || i.code === "no-spending")) return { input: null, issues };

  const [y, m] = asOf.split("-").map(Number) as [number, number];
  const draft: EngineInputDraft = {
    startMonth: monthIndex(y, m),
    people: data.people.map((p) => ({ id: p.id, name: p.name, birthMonth: p.birthMonth })),
    accounts: data.accounts
      .filter((a) => a.type !== "credit" && a.type !== "loan")
      .map((a) => ({
        id: a.id,
        name: a.name,
        bucket: a.bucket,
        balance: a.currentCents / 100,
        includeInFI: a.includeInFi && a.bucket !== "excluded",
        ...(a.costBasisCents !== null ? { costBasis: a.costBasisCents / 100 } : {}),
        ...(a.rothBasisCents !== null ? { rothContributionBasis: a.rothBasisCents / 100 } : {}),
      })),
    debts,
    income: [
      ...data.income.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind as EngineInput["income"][number]["kind"],
        personId: s.personId,
        monthly: s.monthlyCents / 100,
        growth: s.growth as "raise" | "inflation" | "none",
        phase: s.phase as "working" | "retired" | "always",
        ...(s.startAge !== null ? { startAge: s.startAge } : {}),
        ...(s.endAge !== null ? { endAge: s.endAge } : {}),
      })),
      ...(measuredPay && data.measuredIncome && data.people[0]
        ? [
            {
              id: MEASURED_INCOME_ID,
              name: "Take-home pay (measured)",
              kind: "takeHome" as const,
              personId: data.people[0].id,
              // Without the business's income when the business is left out (its profit is its own line).
              monthly: biz
                ? Math.max(0, data.measuredIncome.annualCents - data.measuredIncome.businessAnnualCents) /
                  1200
                : measuredMonthlyCents(data.measuredIncome) / 100,
              growth: "inflation" as const,
              phase: "working" as const,
            },
            ...(biz && biz.net > 0
              ? [
                  {
                    id: BUSINESS_PROFIT_ID,
                    name: "Business profit (measured)",
                    kind: "other" as const,
                    personId: data.people[0].id,
                    monthly: biz.net / 12,
                    growth: "inflation" as const,
                    phase: "working" as const,
                  },
                ]
              : []),
          ]
        : []),
      ...scenario.extraIncome,
    ],
    contributions: data.contributions.map((c) => ({
      id: c.id,
      name: c.name,
      bucket: c.bucket === "excluded" ? "taxable" : c.bucket,
      monthly: c.monthlyCents / 100,
      growth: c.growth as "raise" | "inflation" | "none",
    })),
    spending: {
      currentAnnual: spend.annual,
      currentEssentialAnnual: spend.essential,
      retirementAdjustments: [
        ...scenario.retirementAdjustments,
        // The business's loss is counted while working (in currentAnnual) and stops at retirement.
        ...(biz && biz.net < 0
          ? [
              {
                id: BUSINESS_LOSS_ID,
                label: "Business loss stops at retirement",
                annual: biz.net,
                essential: false,
              },
            ]
          : []),
      ],
    },
    assumptions: scenario.assumptions,
    debtPlan: scenario.debtPlan,
    policy: scenario.policy,
  };
  try {
    return { input: parseEngineInput(draft), issues };
  } catch (e) {
    // Plain words for the screen; the field paths say where to look.
    const fields =
      e instanceof ZodError
        ? [...new Set(e.issues.map((i) => String(i.path.at(-1) ?? i.path[0] ?? "")).filter(Boolean))]
        : [];
    const message = fields.length
      ? `Some numbers in your plan are out of range (${fields.slice(0, 3).join(", ")}). Open the plan and check them.`
      : "Your plan could not be calculated. Open the plan and check its numbers.";
    issues.push({ code: "invalid", message });
    return { input: null, issues };
  }
}

export interface HouseholdPlan {
  data: HouseholdData;
  scenario: Scenario;
  scenarioRow: ScenarioRow;
  input: EngineInput | null;
  result: PlanResult | null;
  issues: SnapshotIssue[];
  asOf: string;
}

export async function planForScenario(
  ctx: Ctx,
  scenarioId?: string | null,
  asOf = todayISO(),
): Promise<HouseholdPlan> {
  const [data, scenarioRow] = await Promise.all([loadHousehold(ctx, asOf), loadScenario(ctx, scenarioId)]);
  const scenario = readScenario(scenarioRow);
  const { input, issues } = buildEngineInput(data, scenario, asOf);
  return { data, scenario, scenarioRow, input, result: input ? runPlan(input) : null, issues, asOf };
}
