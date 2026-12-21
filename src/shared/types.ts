// Shared domain types used by both the Electron main process and the React renderer.
// Framework-agnostic: no imports from Electron, React, or the DB driver.
// Money is always represented as integer cents (minor currency units) to avoid float errors.

export type AccountType =
  | "checking"
  | "savings"
  | "credit_card"
  | "loan"
  | "installment"
  | "investment"
  | "asset";

/** Payment-allocation strategy for an installment/BNPL account. */
export type PaymentAllocation = "per_plan" | "waterfall_soonest";

/** Clearance state of a transaction. */
export enum ClearedState {
  Uncleared = 0,
  Cleared = 1,
  Reconciled = 2,
}

/**
 * Per-side reconciled bitmask on `transaction.reconciled` (separate from
 * `cleared`). A transfer can be reconciled on each side independently:
 *   0 = not reconciled, 1 = from-account side, 2 = to-account side, 3 = both.
 * Non-transfers (expense/income) only ever use one bit (the side they touch).
 */
export const ReconcileBit = { From: 1, To: 2 } as const;

export interface Account {
  id: string; // UUID
  name: string;
  type: AccountType;
  currency: string; // ISO 4217, e.g. "USD"
  accountCode: string | null; // user-specifiable Account ID (external/bank id)
  openingBalanceCents: number;
  openingBalanceDate: string | null; // ISO 8601 date for the opening balance (nullable)
  // Loan/mortgage fields (null for non-loan accounts)
  interestRateBps: number | null; // annual rate in basis points (e.g. 4.25% => 425)
  principalCents: number | null;
  termMonths: number | null;
  escrowPaymentCents: number | null; // monthly escrow portion of a mortgage payment
  escrowTarget: string | null; // escrow destination: 'cat:<id>' | 'acct:<id>' (null = default Escrow category)
  websiteUrl: string | null; // account website / login URL
  notes: string | null; // free-form account notes
  paymentAllocation: PaymentAllocation | null; // installment/BNPL allocation mode (null otherwise)
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  deletedAt: string | null; // soft delete
}

/** Whether a category applies to income, expense, or both directions. */
export type CategoryApplicability = "income" | "expense" | "both";

export interface Category {
  id: string; // UUID
  name: string;
  parentId: string | null;
  applicability: CategoryApplicability;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/**
 * Hybrid double-entry transaction (Option B).
 * - amountCents is always POSITIVE; direction is implied by from/to.
 * - Transfer:  fromAccountId + toAccountId set, categoryId null.
 * - Expense:   fromAccountId set, toAccountId null, categoryId set (spending category).
 * - Income:    toAccountId set, fromAccountId null, categoryId set (income category).
 * Invariant: at least one of fromAccountId / toAccountId must be set.
 */
export interface Transaction {
  id: string; // UUID
  date: string; // ISO 8601 date
  payee: string | null;
  memo: string | null;
  amountCents: number; // always >= 0
  fromAccountId: string | null;
  toAccountId: string | null;
  categoryId: string | null;
  cleared: ClearedState;
  /** Per-side reconciled bitmask (see ReconcileBit): 0 none, 1 from, 2 to, 3 both. */
  reconciled: number;
  importId: string | null; // bank FITID etc., for dedupe
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/**
 * A split line item of a transaction. `amountCents` is SIGNED relative to the
 * owning account (the transaction's from/to perspective). Each split is EITHER a
 * category leg (categoryId set) OR a transfer leg (transferAccountId set).
 */
export interface TransactionSplit {
  id: string;
  transactionId: string;
  amountCents: number; // signed
  categoryId: string | null;
  transferAccountId: string | null;
  memo: string | null;
  /** For transfer legs: whether the counterparty (transferAccountId) side is reconciled (0/1). */
  reconciled: number;
  /** Installment plan this leg pays down (installment/BNPL accounts), or null. */
  planId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/** Input for one split leg when creating/updating a split transaction. */
export interface NewSplitInput {
  amountCents: number; // signed (owning-account perspective)
  categoryId?: string | null;
  transferAccountId?: string | null;
  memo?: string | null;
  planId?: string | null;
}

/**
 * Result of auto-computing a principal/interest split for a loan payment: the
 * ready-to-save split legs plus the computed magnitudes for display.
 */
export interface LoanPaymentSplitResult {
  interestCents: number;
  principalCents: number;
  /** Escrow portion (0 when the loan has no escrow payment set). */
  escrowCents: number;
  /** The signed split legs (owning-account perspective), summing to the payment. */
  splits: NewSplitInput[];
}

/**
 * Where a paycheck deduction (or employer contribution) is routed:
 *  - "category": a spending category (an expense leg), e.g. Taxes:Federal.
 *  - "transfer": another tracked account (a transfer leg), e.g. a 401(k)/HSA.
 * Exactly one of categoryId / accountId is set, matching `target`.
 */
export interface PaycheckLineTarget {
  target: "category" | "transfer";
  categoryId?: string | null;
  accountId?: string | null;
}

/** One withholding/deduction line on a paycheck (a positive magnitude in cents). */
export interface PaycheckDeduction extends PaycheckLineTarget {
  label: string; // e.g. "Federal Income Tax", "Health Insurance", "401(k)"
  amountCents: number; // positive magnitude withheld from gross
}

/**
 * An employer-side contribution that does NOT flow through net pay (e.g. an
 * employer 401(k) match or HSA contribution). Modeled as a SEPARATE transaction,
 * not a leg of the deposit, because the employee never receives this money as cash.
 */
export interface EmployerContribution extends PaycheckLineTarget {
  label: string;
  amountCents: number; // positive magnitude the employer contributes
  /** Source category for the employer's money (income), e.g. "Income:Employer 401k Match". */
  sourceCategoryId?: string | null;
}

/** Full input describing a paycheck to be turned into transaction(s). */
export interface PaycheckInput {
  date: string; // pay date (ISO 8601)
  employer: string; // payee
  memo?: string | null;
  /** Account the net pay is deposited into (e.g. Checking). */
  depositAccountId: string;
  /** Gross pay (positive magnitude in cents) before deductions. */
  grossCents: number;
  /** Income category the gross is attributed to (e.g. "Income:Salary"). */
  grossCategoryId: string;
  /** Employee-side deductions withheld from gross (taxes, insurance, 401k, ...). */
  deductions: PaycheckDeduction[];
  /** Optional employer-side contributions (separate transactions; e.g. 401k match). */
  employerContributions?: EmployerContribution[];
}

/** Input shape for creating an account (server fills id/timestamps). */
export interface NewAccountInput {
  name: string;
  type: AccountType;
  currency?: string;
  accountCode?: string | null;
  openingBalanceCents?: number;
  openingBalanceDate?: string | null;
  interestRateBps?: number | null;
  principalCents?: number | null;
  termMonths?: number | null;
  escrowPaymentCents?: number | null;
  escrowTarget?: string | null;
  websiteUrl?: string | null;
  notes?: string | null;
  paymentAllocation?: PaymentAllocation | null;
}

/** Partial update for an account (id required). Only provided fields change. */
export interface UpdateAccountInput {
  id: string;
  name?: string;
  type?: AccountType;
  currency?: string;
  accountCode?: string | null;
  openingBalanceCents?: number;
  openingBalanceDate?: string | null;
  interestRateBps?: number | null;
  escrowPaymentCents?: number | null;
  escrowTarget?: string | null;
  websiteUrl?: string | null;
  notes?: string | null;
  paymentAllocation?: PaymentAllocation | null;
}

// ---- Installment / BNPL plans ----

/** One financed installment plan within an installment/BNPL account. */
export interface LoanPlan {
  id: string;
  accountId: string;
  label: string; // user label, e.g. "Wayfair couch — Mar 2026"
  originationDate: string; // ISO date
  expirationDate: string | null; // ISO date; drives the waterfall ordering
  principalCents: number; // original financed amount
  rateBps: number; // annual APR in basis points (0 = interest-free)
  numPayments: number; // scheduled installment count
  paymentCents: number; // fixed installment amount (0 = derive)
  purchaseCategoryId: string | null; // primary expense category for the originating purchase (first leg; null = uncategorized)
  purchaseTxnId: string | null; // the originating purchase transaction id (null = none recorded)
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/** One category leg of an originating purchase (amounts are positive magnitudes;
 *  they must sum to the plan principal). A null categoryId is uncategorized. */
export interface PurchaseCategoryLeg {
  categoryId: string | null;
  amountCents: number;
  memo?: string | null;
}

export interface NewLoanPlanInput {
  accountId: string;
  label: string;
  originationDate: string;
  expirationDate?: string | null;
  principalCents: number;
  rateBps?: number;
  numPayments?: number;
  paymentCents?: number;
  /** When true, post the originating purchase transaction on creation. The
   *  purchase is a charge against the installment account (raising its liability
   *  by the principal) with one or more expense category legs. */
  recordPurchase?: boolean;
  /** Single expense category for the purchase (convenience for one leg; null =
   *  uncategorized). Ignored when purchaseSplits is provided. */
  purchaseCategoryId?: string | null;
  /** Multiple expense category legs for the purchase (must sum to principal).
   *  Takes precedence over purchaseCategoryId when non-empty. */
  purchaseSplits?: PurchaseCategoryLeg[];
}

export interface UpdateLoanPlanInput {
  id: string;
  label?: string;
  originationDate?: string;
  expirationDate?: string | null;
  principalCents?: number;
  rateBps?: number;
  numPayments?: number;
  paymentCents?: number;
  purchaseCategoryId?: string | null;
}

/** Record an originating purchase for an EXISTING plan (retroactive). */
export interface RecordPlanPurchaseInput {
  planId: string;
  /** Single expense category (null = uncategorized). Ignored when splits given. */
  categoryId?: string | null;
  /** Multiple expense category legs (must sum to principal). */
  splits?: PurchaseCategoryLeg[];
}

/**
 * A manual adjustment to a single installment/BNPL plan. Posted as ONE
 * transaction owned by the installment account (no external cash source), with:
 *   - an optional SIGNED principal adjustment (a transfer leg tagged with the
 *     plan): positive reduces the plan's remaining balance (a credit), negative
 *     raises it (a charge). Offset to `principalCategoryId`.
 *   - an optional late fee (a category expense leg tagged with the plan) that is
 *     recorded/attributed to the plan but does NOT change its remaining balance.
 * At least one of a non-zero principal adjustment or a positive fee is required.
 */
export interface AdjustPlanInput {
  planId: string;
  date: string;
  /** Signed principal change in cents: >0 reduces the balance, <0 raises it. */
  principalAdjustmentCents?: number;
  /** Category for the principal adjustment's offset leg (e.g. "Adjustment"). */
  principalCategoryId?: string | null;
  /** Late fee amount in cents (>= 0); does not affect the remaining balance. */
  feeCents?: number;
  /** Expense category for the late fee leg (e.g. "Late Fee"). */
  feeCategoryId?: string | null;
  /** Optional memo applied to the adjustment transaction. */
  memo?: string | null;
}

/** A plan plus its COMPUTED remaining balance and payment progress. */
export interface PlanBalance {
  plan: LoanPlan;
  /** Remaining principal in cents = principal − attributed principal payments. */
  remainingCents: number;
  /** Number of payments attributed to this plan so far. */
  paymentsMade: number;
}

/** One entry in a plan's transaction history (a principal payment + running balance). */
export interface PlanLedgerEntry {
  transactionId: string;
  date: string;
  payee: string | null;
  memo: string | null;
  /**
   * Signed principal paydown applied to the plan by this entry (cents).
   * Positive reduces the remaining balance (a payment/credit); negative raises
   * it (a principal charge/adjustment).
   */
  principalCents: number;
  /** Interest paid alongside this principal on the same transaction (positive cents). */
  interestCents: number;
  /** Late fees / other non-interest costs attributed to the plan (positive cents). */
  feeCents: number;
  /** Remaining plan balance after this entry (cents). */
  runningBalanceCents: number;
}

// ---- Assets & valuations (Phase 1) ----

/** Broad classification of an owned asset. */
export type AssetClass =
  | "security" // stocks, mutual funds, ETFs (market-priceable)
  | "real_estate"
  | "vehicle"
  | "collectible"
  | "cash"
  | "other";

/** Micro-unit scale factor (x1e6) used for asset quantities and per-unit values. */
export const MICRO = 1_000_000;

/**
 * A thing you own whose value changes over time independently of transactions.
 * Belongs to an 'investment' or 'asset' account. `quantityMicro` is in micro-units
 * (x1e6): a single indivisible asset is 1_000_000 (= 1.0); a security holds a share
 * count. Its worth in cents is derived from the latest valuation (see AssetHolding).
 */
export interface Asset {
  id: string; // UUID
  accountId: string;
  name: string;
  assetClass: AssetClass;
  symbol: string | null; // ticker for market-priced assets (nullable)
  quantityMicro: number; // shares/units x1e6
  metadata: string | null; // JSON blob (address, VIN, purchase info, notes, ...)
  currency: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/**
 * A point-in-time per-unit valuation of an asset. `valueMicros` is the per-unit
 * value in MICRO-CENTS (cents-per-unit x 1e6 == dollars-per-unit x 100 x 1e6);
 * use the worth-module converters at the UI boundary. The most recent (max
 * asOfDate) valuation is "current".
 */
export interface AssetValuation {
  id: string; // UUID
  assetId: string;
  asOfDate: string; // ISO 8601 date
  valueMicros: number; // per-unit value in micro-cents (see above)
  source: string | null; // 'manual' | 'appraisal' | 'stooq' | ...
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/** Input shape for creating an asset (server fills id/timestamps). */
export interface NewAssetInput {
  accountId: string;
  name: string;
  assetClass?: AssetClass;
  symbol?: string | null;
  quantityMicro?: number; // defaults to 1_000_000 (1.0)
  metadata?: string | null;
  currency?: string;
}

/** Partial update for an asset (id required). Only provided fields change. */
export interface UpdateAssetInput {
  id: string;
  name?: string;
  assetClass?: AssetClass;
  symbol?: string | null;
  quantityMicro?: number;
  metadata?: string | null;
  currency?: string;
}

/** Input for recording/replacing a valuation for an asset on a given date. */
export interface NewValuationInput {
  assetId: string;
  asOfDate: string; // ISO date
  valueMicros: number; // per-unit value in micro-cents (dollars x 100 x 1e6)
  source?: string | null;
}

/**
 * An asset plus its computed current holding value. `valueCents` =
 * round(quantityMicro * latestValueMicros / 1e12); null latest valuation => 0.
 */
export interface AssetHolding {
  asset: Asset;
  latestValuation: AssetValuation | null;
  valueCents: number;
}

/** Kind of investment transaction (Option A lots). */
export type InvestmentAction = "buy" | "sell" | "div" | "reinvest" | "grant" | "add";

/**
 * An investment transaction (lot). Changes an asset's share count and/or moves
 * cash. `quantityMicro` is signed shares x1e6 (buy/reinvest +, sell -, div 0);
 * `priceMicros` is per-share micro-cents; `feesCents` and `cashCents` are cents
 * (cashCents is the signed effect on the account, computed at creation).
 */
export interface InvestmentTransaction {
  id: string;
  assetId: string;
  accountId: string;
  date: string; // ISO date
  action: InvestmentAction;
  quantityMicro: number; // signed shares x1e6
  priceMicros: number; // per-share micro-cents
  feesCents: number;
  cashCents: number; // signed cash effect on the account
  cashTxnId: string | null; // linked cash (trade) leg transaction id
  incomeTxnId: string | null; // linked categorized income leg (grant/reinvest)
  feeTxnId: string | null; // linked categorized fee expense leg (Option A)
  memo: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/**
 * Input for recording a trade. Quantities/prices are given in human units and
 * converted to micro-units by the repository. For 'div' (cash dividend), pass
 * `cashCents` (the dividend amount) and 0 shares/price. For buy/sell/reinvest,
 * pass `units` (shares) and `pricePerUnitCents` (per-share, in cents). For 'grant'
 * (salary/RSU stock grant), pass `units` + `pricePerUnitCents`: the grant value
 * (units*price) is recorded as categorized income and the shares are acquired at
 * that cost basis, so net cash change is just -fees.
 */
export interface NewTradeInput {
  accountId: string;
  /** Existing asset to trade. Provide this OR `newAsset` to create one inline. */
  assetId?: string;
  /** Inline security creation (used when assetId is not given). `symbol` is the
   *  ticker (null/omitted for assets without one, e.g. private funds). */
  newAsset?: { name: string; symbol?: string | null; assetClass?: AssetClass };
  date: string;
  action: InvestmentAction;
  /** Share count in human units (e.g. 12.5). Ignored/zero for cash 'div'. */
  units?: number;
  /**
   * Per-share price in cents (e.g. 8840 = $88.40). MAY be fractional to preserve
   * sub-cent precision (e.g. 8812.3456 = $88.123456); the repository rounds to
   * micro-cents for storage. Ignored/zero for cash 'div'.
   */
  pricePerUnitCents?: number;
  /** Commission/fees in cents (>= 0). */
  feesCents?: number;
  /**
   * Expense category for the fees. When set, fees are recorded as a SEPARATE
   * categorized expense transaction (Option A) and are excluded from the trade
   * cash leg and the cost basis. When omitted, fees are folded into the trade
   * cash amount and capitalized into cost basis (the default behavior).
   */
  feeCategoryId?: string | null;
  /** For 'div': the cash dividend amount in cents (before fees). */
  cashCents?: number;
  /**
   * Income category for the income leg of grant/div/reinvest (Salary, Dividend,
   * etc.). Null/omitted leaves the income transaction uncategorized. Ignored for
   * buy/sell (they carry no income).
   */
  categoryId?: string | null;
  memo?: string | null;
}

/**
 * Computed holding for a security, derived from its investment-transaction lots:
 * total shares and market value at the latest valuation.
 */
export interface SecurityHolding {
  asset: Asset;
  sharesMicro: number; // net shares x1e6 from all lots
  latestValuation: AssetValuation | null;
  marketValueCents: number; // sharesMicro * latest price
  /** Number of (non-deleted) investment transactions for this holding. */
  txnCount?: number;
}

/**
 * One normalized row from an investment-history CSV import, ready to become a
 * recordTrade call. Prices/units are in human units; the repository converts.
 */
export interface InvestmentImportRow {
  date: string; // ISO date
  securityName: string;
  action: InvestmentAction; // 'buy' | 'sell'
  units: number; // positive share count
  pricePerUnitCents: number; // per-share price in cents (may be fractional)
  amountCents: number; // gross cash magnitude (cents)
  rawType: string; // original transaction-type string
}

/**
 * Net worth of a single account. For cash-style accounts (checking/savings/
 * credit_card/loan) worth == balanceCents. For investment/asset accounts,
 * worth == cash balance (opening + transactions) + sum of holding values.
 */
export interface AccountWorth {
  accountId: string;
  cashCents: number; // balance from opening + transactions
  holdingsCents: number; // sum of asset holding values (0 for cash accounts)
  worthCents: number; // cashCents + holdingsCents
}

/** One optional reconciliation adjustment (interest / fee / manual adjustment). */
export interface ReconcileAdjustment {
  date: string;
  description: string | null;
  amountCents: number; // signed (inflow +, outflow -); 0 = ignored
  categoryId: string | null;
}

/** Input for reconciling an account: mark txns reconciled + create adjustments. */
export interface ReconcileInput {
  accountId: string;
  reconcileIds: string[];
  adjustments?: ReconcileAdjustment[];
}

/** Input shape for creating a transaction. */
export interface NewTransactionInput {
  date: string;
  payee?: string | null;
  memo?: string | null;
  amountCents: number;
  fromAccountId?: string | null;
  toAccountId?: string | null;
  categoryId?: string | null;
  cleared?: ClearedState;
  importId?: string | null;
  /**
   * Optional split legs. When provided with 2+ legs, the transaction is stored as
   * a split: inline categoryId/from-to counterparty are cleared and these legs are
   * written. Legs must sum to the transaction's signed effect on the owning account.
   */
  splits?: NewSplitInput[] | null;
}

/** Partial update for a transaction (id required). */
export interface UpdateTransactionInput {
  id: string;
  date?: string;
  payee?: string | null;
  memo?: string | null;
  amountCents?: number;
  fromAccountId?: string | null;
  toAccountId?: string | null;
  categoryId?: string | null;
  cleared?: ClearedState;
  /** Replace the transaction's split legs. Empty array or null clears splits. */
  splits?: NewSplitInput[] | null;
}

/** Input shape for creating a category. */
export interface NewCategoryInput {
  name: string;
  parentId?: string | null;
  applicability?: CategoryApplicability;
}

/** Partial update for a category (id required). */
export interface UpdateCategoryInput {
  id: string;
  name?: string;
  parentId?: string | null;
  applicability?: CategoryApplicability;
}

/** Current balance of an account, in cents. */
export interface AccountBalance {
  accountId: string;
  balanceCents: number;
}

/** A ledger row for a specific account: the transaction plus a computed running balance. */
export interface LedgerRow {
  /**
   * Row kind. "opening" is a synthetic row derived from the account's opening
   * balance/date (editable in the ledger, sortable by date); "transaction" is a
   * real transaction row.
   */
  kind: "opening" | "transaction";
  /** The transaction for "transaction" rows; null for the synthetic opening row. */
  transaction: Transaction | null;
  /** Signed effect on THIS account, in cents (inflow positive, outflow negative). */
  signedAmountCents: number;
  /**
   * Optional display-only amount override for the Amount cell (does NOT affect the
   * running balance). Used by Search results to show the matched split-leg amount
   * instead of the whole transaction total when a category search matched via a
   * split leg. When undefined, the Amount cell shows signedAmountCents.
   */
  displayAmountCents?: number;
  /** Running balance of THIS account after this transaction, in cents. */
  runningBalanceCents: number;
  /** True when this transaction has stored split legs (derived from split rows). */
  isSplit?: boolean;
  /** The transaction's split legs (empty for unsplit rows). */
  splits?: TransactionSplit[];
  /**
   * Investment-trade details when this transaction is the cash/income leg of an
   * investment lot (buy/sell/dividend/reinvest/grant). Present only for such rows
   * so the ledger can show the security ticker/name, shares, and price per share.
   */
  trade?: LedgerTradeInfo;
}

/** Compact investment-trade description attached to a ledger row for display. */
export interface LedgerTradeInfo {
  action: InvestmentAction;
  symbol: string | null;
  assetName: string;
  /** Shares in human units (e.g. 12.5); 0 for a cash dividend. */
  units: number;
  /** Price per share in cents (e.g. 8840 = $88.40); 0 for a cash dividend. */
  pricePerUnitCents: number;
}

// ---- Import / Export (M5 / M6) ----

export type ImportFormat = "csv" | "ofx" | "qif" | "pdf";
export type ExportFormat = "csv" | "qif" | "pdf" | "png";

/**
 * A normalized row parsed from a bank file, before it is turned into a
 * Transaction. `amountCents` is SIGNED (negative = outflow from the account,
 * positive = inflow), which is how bank files express amounts.
 */
export interface ParsedRow {
  date: string; // ISO 8601 (YYYY-MM-DD)
  payee: string | null;
  memo: string | null;
  amountCents: number; // signed
  importId: string | null; // bank FITID or synthesized dedupe key
  /**
   * Parsed transfer counterparty reference from a "Transfer Account ID" field,
   * e.g. {dir:"to", code:"1234"}. Direction is relative to the imported account.
   * Null when the row is not a transfer or no such field was present.
   */
  transferAccountRef?: { dir: "to" | "from"; code: string } | null;
  /**
   * Resolved counterparty account PK (set by the UI after matching the code to an
   * existing account, or via the manual resolve dialog). Null/undefined = external.
   */
  resolvedTransferAccountId?: string | null;
}

/** Column-index mapping for CSV import (0-based column indices, or null if unused). */
export interface CsvColumnMapping {
  date: number;
  payee: number | null;
  memo: number | null;
  amount: number | null; // single signed amount column
  debit: number | null; // OR separate debit column (positive = outflow)
  credit: number | null; // OR separate credit column (positive = inflow)
  transferAccountId: number | null; // "Transfer Account ID" column (TO:/FROM:<code>)
  hasHeaderRow: boolean;
  dateFormat: "iso" | "us" | "eu"; // YYYY-MM-DD | MM/DD/YYYY | DD/MM/YYYY
  /**
   * When true, negate parsed amounts. Bank/statement CSVs (esp. credit cards)
   * often use positive = outgoing / negative = incoming, the opposite of the
   * internal convention (negative = outflow, positive = inflow).
   */
  invertAmounts?: boolean;
}

/** A previewed import row plus whether it is a duplicate of an existing transaction. */
export interface ImportPreviewRow {
  row: ParsedRow;
  duplicate: boolean;
}

export interface ImportPreview {
  format: ImportFormat;
  rows: ImportPreviewRow[];
  totalParsed: number;
  duplicateCount: number;
}

// ---- Charts / Aggregation (M3) ----

/** Scope for chart aggregation: a specific account, or all accounts combined. */
export type ChartScope = { kind: "account"; accountId: string } | { kind: "all" };

/** Inclusive ISO date range (either bound may be null = unbounded). */
export interface DateRange {
  start: string | null; // YYYY-MM-DD
  end: string | null; // YYYY-MM-DD
}

/** One slice of the spending-by-category pie. */
export interface CategorySpend {
  categoryId: string | null; // null = uncategorized
  categoryName: string;
  amountCents: number; // positive magnitude of spending
}

/** One bar of the spending-by-month chart. */
export interface MonthSpend {
  month: string; // YYYY-MM
  spendingCents: number; // positive magnitude of outflow
  incomeCents: number; // positive magnitude of inflow
}

/**
 * Raw data needed by the charts panel. The renderer runs the (pure) aggregation
 * so date-range/scope changes are instant without extra IPC round-trips.
 */
export interface AggregateData {
  accounts: Account[];
  categories: Category[];
  transactions: Transaction[];
  splits: TransactionSplit[];
}

// ---- Recurring rules & projection (M4) ----

export type Frequency = "weekly" | "biweekly" | "monthly" | "bimonthly" | "yearly";
export type EstimateMode = "fixed" | "average" | "last";

/** How to adjust a pay date that lands on a weekend (Sat/Sun). */
export type WeekendAdjust = "before" | "on" | "after";

export interface RecurringRule {
  id: string;
  name: string;
  amountCents: number | null; // required for 'fixed'; ignored for average/last
  estimateMode: EstimateMode;
  fromAccountId: string | null;
  toAccountId: string | null;
  categoryId: string | null;
  frequency: Frequency;
  intervalCount: number; // every N periods (>=1)
  startDate: string; // ISO date
  endDate: string | null; // ISO date or null = indefinite
  dayOfMonth: number | null; // monthly pay date, and bi-monthly's FIRST pay date (1-31; 30/31 clamp)
  dayOfMonth2: number | null; // bi-monthly's SECOND pay date (1-31; 30/31 clamp)
  dayOfWeek: number | null; // weekly/biweekly pay day (0=Sun .. 6=Sat)
  weekendAdjust: WeekendAdjust; // shift date-anchored pay dates off weekends
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface NewRecurringRuleInput {
  name: string;
  amountCents?: number | null;
  estimateMode?: EstimateMode;
  fromAccountId?: string | null;
  toAccountId?: string | null;
  categoryId?: string | null;
  frequency: Frequency;
  intervalCount?: number;
  startDate: string;
  endDate?: string | null;
  dayOfMonth?: number | null;
  dayOfMonth2?: number | null;
  dayOfWeek?: number | null;
  weekendAdjust?: WeekendAdjust;
}

export interface UpdateRecurringRuleInput extends Partial<NewRecurringRuleInput> {
  id: string;
}

/** A single projected (not-yet-real) occurrence produced by a recurring rule. */
export interface ProjectedOccurrence {
  ruleId: string;
  ruleName: string;
  date: string; // ISO date
  /** Signed effect on the projected account, in cents (inflow +, outflow -). */
  signedAmountCents: number;
  fromAccountId: string | null;
  toAccountId: string | null;
  categoryId: string | null;
  /** For loan rules: principal/interest split of a payment (magnitudes). */
  principalCents?: number;
  interestCents?: number;
}

/** A projected ledger row for an account: occurrence + running projected balance. */
export interface ProjectionRow {
  occurrence: ProjectedOccurrence;
  runningBalanceCents: number;
}

/** A point on the balance-forecast chart. */
export interface ForecastPoint {
  date: string; // YYYY-MM-DD
  balanceCents: number;
}
