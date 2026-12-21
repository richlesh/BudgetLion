// Registers IPC handlers that bridge renderer requests to the DB + domain layer.

import { BrowserWindow, dialog, ipcMain } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { IPC } from "../../src/shared/ipc.js";
import type { AccountProjection, DataBundle } from "../../src/shared/ipc.js";
import type {
  AccountBalance,
  AggregateData,
  NewAccountInput,
  NewCategoryInput,
  NewRecurringRuleInput,
  NewTransactionInput,
  ReconcileInput,
  ParsedRow,
  UpdateCategoryInput,
  UpdateRecurringRuleInput,
  UpdateTransactionInput,
  UpdateAccountInput,
  NewAssetInput,
  UpdateAssetInput,
  NewValuationInput,
  AccountWorth,
  AssetHolding,
  NewTradeInput,
  SecurityHolding,
  InvestmentImportRow,
  NewLoanPlanInput,
  UpdateLoanPlanInput,
  RecordPlanPurchaseInput,
  AdjustPlanInput,
  LedgerRow,
} from "../../src/shared/types.js";
import { buildLedger, currentBalance } from "../../src/core/balances.js";
import { displaySign } from "../../src/core/money.js";
import { todayIso } from "../../src/core/localDate.js";
import { categoryDisplayName } from "../../src/core/categories.js";
import {
  accountWorth,
  holdingsForAssets,
  securityHolding,
} from "../../src/core/worth.js";
import { refreshPrices } from "../prices/index.js";
import { backfillMonthlyHistory } from "../prices/index.js";
import { lookupSymbols } from "../prices/index.js";
import { fetchPriceOnDate } from "../prices/index.js";
import { extractPdfText } from "../paycheck/pdfText.js";
import { isExcelFile, excelToGrid } from "../import/excel.js";
import { extractTransactions } from "../ai/extract.js";
import { parsePaycheckText } from "../../src/core/paycheckParse.js";
import * as undoJournal from "../db/undo.js";
import { validateTransaction } from "../../src/core/validation.js";
import { rowToTransaction } from "../../src/core/import/index.js";
import { balanceForecast, projectLedger, addMonthsISO } from "../../src/core/recurring.js";
import * as repo from "../db/repository.js";
import { arePairSimilar, isAiAvailable } from "../ai/similarity.js";
import { recordAiUsage } from "../dialogs.js";
import {
  currentDbName,
  dbBackup,
  dbNew,
  dbOpen,
  dbOpenDefault,
  dbRestore,
  dbSaveAs,
} from "../db/manage.js";

/**
 * Cached full ledger for the most recently paged account, so a windowed
 * getLedgerPage/getLedgerCount can serve slices without rebuilding on every
 * page request. The cache is validated against a cheap DB "signature" (row
 * count + max updated_at), so any add/edit/delete/undo automatically invalidates
 * it — no manual wiring into mutation handlers required.
 *
 * We cache exactly ONE account's ledger (the one being scrolled). Building the
 * full ledger is O(n log n) and fast even at 250k rows; the win is not
 * re-serializing ~31 MB over IPC and not loading every row into the grid.
 */
let ledgerCache: { accountId: string; signature: string; rows: LedgerRow[] } | null = null;

/** Build (or reuse a cached) full ledger for an account, validated by signature. */
function buildLedgerCached(accountId: string): LedgerRow[] {
  const signature = repo.ledgerSignature(accountId);
  if (ledgerCache && ledgerCache.accountId === accountId && ledgerCache.signature === signature) {
    return ledgerCache.rows;
  }
  const account = repo.listAccounts().find((a) => a.id === accountId);
  if (!account) throw new Error(`Account not found: ${accountId}`);
  const owned = repo.transactionsForAccount(accountId);
  const counterpartyIds = repo.transactionIdsWithTransferSplitTo(accountId);
  const ownedIds = new Set(owned.map((t) => t.id));
  const extra = repo.transactionsByIds(counterpartyIds.filter((id) => !ownedIds.has(id)));
  const txns = [...owned, ...extra];
  const splitsByTx = repo.splitsForTransactions(txns.map((t) => t.id));
  const tradeByTxn = repo.tradeInfoByTxnId(txns.map((t) => t.id));
  const rows = buildLedger(account, txns, splitsByTx, tradeByTxn);
  ledgerCache = { accountId, signature, rows };
  return rows;
}

/**
 * Reorder a built ledger by a grid column for the infinite row model's
 * server-side sort. The synthetic opening row is always pinned first. Each row
 * keeps its own (chronological) running balance — sorting reorders rows, it does
 * not re-accumulate balances (matching AG Grid's client-side sort behavior).
 *
 * Supported keys map to the visible column: date, payee, memo, amount
 * (signedAmountCents, display-signed), and category (matching the renderer's
 * Category-cell display: "Split", a transfer's other-account name, or the
 * category display name). Running-balance sort is not supported (only meaningful
 * in date order) and returns the natural chronological order unchanged.
 */
function sortLedgerRows(
  base: LedgerRow[],
  colId: string,
  dir: "asc" | "desc",
  accountId: string
): LedgerRow[] {
  if (colId === "runningBalanceCents") return base;
  const factor = dir === "desc" ? -1 : 1;
  const opening = base.filter((r) => r.kind === "opening");
  const txRows = base.filter((r) => r.kind !== "opening");

  // For category sorting, replicate the renderer's Category-cell display value:
  //   split -> "Split"; transfer -> the OTHER account's name; else the category
  //   display name (or "" when uncategorized). Built lazily and only for category.
  let categoryDisplay: ((r: LedgerRow) => string) | null = null;
  if (colId === "categoryName") {
    const categories = repo.listCategories();
    const accounts = repo.listAccounts();
    const acctNameById = new Map(accounts.map((a) => [a.id, a.name]));
    const catNameById = new Map(categories.map((c) => [c.id, categoryDisplayName(c, categories)]));
    categoryDisplay = (r) => {
      if (r.isSplit) return "split"; // sorts together; case-insensitive key below
      const t = r.transaction;
      if (!t) return "";
      const isTransfer = !!(t.fromAccountId && t.toAccountId);
      if (isTransfer) {
        const otherId = t.fromAccountId === accountId ? t.toAccountId : t.fromAccountId;
        return (otherId && acctNameById.get(otherId)) || "";
      }
      return t.categoryId ? catNameById.get(t.categoryId) ?? "" : "";
    };
  }

  const key = (r: LedgerRow): string | number => {
    const t = r.transaction;
    switch (colId) {
      case "payee":
        return (t?.payee ?? "").toLowerCase();
      case "memo":
        return (t?.memo ?? "").toLowerCase();
      case "categoryName":
        return (categoryDisplay ? categoryDisplay(r) : "").toLowerCase();
      case "signedAmountCents":
        // Sort by the DISPLAYED amount so it matches what the user sees. Liability
        // accounts (credit card/loan/installment) flip the sign for display, so
        // multiply by the account's display sign here.
        return r.signedAmountCents * displaySignForAccount(accountId);
      case "date":
      default:
        return t?.date ?? "";
    }
  };

  const sorted = txRows
    .map((r, i) => ({ r, i, k: key(r) }))
    .sort((a, b) => {
      if (a.k < b.k) return -1 * factor;
      if (a.k > b.k) return 1 * factor;
      return a.i - b.i; // stable: preserve chronological order among equals
    })
    .map((x) => x.r);

  // The opening row sits at the OLDEST end of the ledger: last when sorted by
  // date newest-first, otherwise first. Mirrors LedgerGrid's postSortRows so the
  // client-side and infinite (large-account) modes place it identically.
  return colId === "date" && dir === "desc" ? [...sorted, ...opening] : [...opening, ...sorted];
}

/** Display-sign for an account by id (−1 for liabilities), for matching the UI. */
function displaySignForAccount(accountId: string): 1 | -1 {
  const acct = repo.listAccounts().find((a) => a.id === accountId);
  return acct ? displaySign(acct.type) : 1;
}

/**
 * Filter a built ledger to transaction rows whose date falls within
 * [dateFrom, dateTo] (inclusive; either bound may be null/omitted). Each retained
 * row keeps its true chronological running balance, so a date window behaves like
 * a statement view with a carried-forward balance. The synthetic opening row is
 * omitted when a filter is active (its balance is already folded into the running
 * balance of the visible rows).
 */
function filterLedgerByDate(
  rows: LedgerRow[],
  dateFrom?: string | null,
  dateTo?: string | null
): LedgerRow[] {
  if (!dateFrom && !dateTo) return rows;
  return rows.filter((r) => {
    if (r.kind === "opening") return false;
    const d = r.transaction?.date ?? "";
    if (dateFrom && d < dateFrom) return false;
    if (dateTo && d > dateTo) return false;
    return true;
  });
}

export function registerIpcHandlers(): void {
  ipcMain.handle(IPC.listAccounts, () => repo.listAccounts());

  ipcMain.handle(IPC.createAccount, (_e, input: NewAccountInput) =>
    repo.createAccount(input)
  );

  ipcMain.handle(IPC.updateAccount, (_e, input: UpdateAccountInput) =>
    repo.updateAccount(input)
  );
  ipcMain.handle(IPC.accountIsEmpty, (_e, accountId: string) => repo.accountIsEmpty(accountId));
  ipcMain.handle(IPC.accountHasReconciled, (_e, accountId: string) => repo.accountHasReconciled(accountId));
  ipcMain.handle(IPC.deleteAccount, (_e, accountId: string) => repo.deleteAccount(accountId));

  ipcMain.handle(IPC.getAllBalances, (): AccountBalance[] => {
    const accounts = repo.listAccounts();
    const txns = repo.allTransactions();
    const splitsByTx = repo.splitsForTransactions(txns.map((t) => t.id));
    return accounts.map((a) => ({
      accountId: a.id,
      balanceCents: currentBalance(a, txns, splitsByTx),
    }));
  });

  // Net worth per account: cash balance (opening + transactions) plus, for
  // investment/asset accounts, the sum of asset holding values (latest valuation).
  ipcMain.handle(IPC.getAllWorth, (): AccountWorth[] => {
    const accounts = repo.listAccounts();
    const txns = repo.allTransactions();
    const splitsByTx = repo.splitsForTransactions(txns.map((t) => t.id));
    const assets = repo.listAssets();
    const valuationsByAsset = repo.allValuationsByAsset();
    const lotsByAsset = repo.allInvestmentTxnsByAsset();
    // Group holdings by account id (share counts derived from lots for securities).
    const holdingsByAccount = new Map<string, AssetHolding[]>();
    for (const h of holdingsForAssets(assets, valuationsByAsset, lotsByAsset)) {
      const list = holdingsByAccount.get(h.asset.accountId) ?? [];
      list.push(h);
      holdingsByAccount.set(h.asset.accountId, list);
    }
    return accounts.map((a) =>
      accountWorth(a, txns, splitsByTx, holdingsByAccount.get(a.id) ?? [])
    );
  });

  // ---- Assets & valuations (Phase 1) ----

  ipcMain.handle(IPC.listAssets, (_e, accountId?: string) => repo.listAssets(accountId));
  ipcMain.handle(IPC.createAsset, (_e, input: NewAssetInput) => repo.createAsset(input));
  ipcMain.handle(IPC.updateAsset, (_e, input: UpdateAssetInput) => repo.updateAsset(input));
  ipcMain.handle(IPC.deleteAsset, (_e, id: string) => repo.deleteAsset(id));
  ipcMain.handle(IPC.listValuations, (_e, assetId: string) => repo.valuationsForAsset(assetId));
  ipcMain.handle(IPC.recordValuation, (_e, input: NewValuationInput) =>
    repo.recordValuation(input)
  );
  ipcMain.handle(IPC.deleteValuation, (_e, id: string) => repo.deleteValuation(id));
  ipcMain.handle(IPC.getHoldings, (_e, accountId: string): AssetHolding[] => {
    const assets = repo.listAssets(accountId);
    const valuationsByAsset = repo.allValuationsByAsset();
    const lotsByAsset = repo.allInvestmentTxnsByAsset();
    return holdingsForAssets(assets, valuationsByAsset, lotsByAsset);
  });

  // ---- Investment transactions (Option A) ----

  ipcMain.handle(IPC.recordTrade, (_e, input: NewTradeInput) => repo.recordTrade(input));
  ipcMain.handle(IPC.deleteInvestmentTxn, (_e, id: string) => repo.deleteInvestmentTxn(id));
  ipcMain.handle(IPC.commitInvestmentImport, (_e, accountId: string, rows: InvestmentImportRow[]) =>
    repo.commitInvestmentImport(accountId, rows)
  );
  ipcMain.handle(IPC.listInvestmentTxns, (_e, accountId: string) =>
    repo.investmentTxnsForAccount(accountId)
  );
  ipcMain.handle(IPC.investmentTxnsForAsset, (_e, assetId: string) =>
    repo.investmentTxnsForAsset(assetId)
  );
  ipcMain.handle(IPC.updateTradeShares, (_e, id: string, units: number) =>
    repo.updateTradeShares(id, units)
  );
  // Security holdings for an account: shares and market value per security.
  ipcMain.handle(IPC.getSecurityHoldings, (_e, accountId: string): SecurityHolding[] => {
    const assets = repo.listAssets(accountId).filter((a) => a.assetClass === "security");
    const valuationsByAsset = repo.allValuationsByAsset();
    const lotsByAsset = repo.allInvestmentTxnsByAsset();
    return assets.map((a) => {
      const lots = lotsByAsset.get(a.id) ?? [];
      return {
        ...securityHolding(a, lots, valuationsByAsset.get(a.id) ?? []),
        txnCount: lots.filter((l) => l.deletedAt == null).length,
      };
    });
  });

  // ---- Phase 2: automated price fetching (opt-in) ----

  ipcMain.handle(IPC.refreshPrices, async (_e, accountId?: string) => {
    // Gather (assetId, symbol) pairs for security assets to price.
    const assets = repo
      .listAssets(accountId)
      .filter((a) => a.assetClass === "security" && a.symbol);
    return refreshPrices(assets.map((a) => ({ assetId: a.id, symbol: a.symbol as string })));
  });

  ipcMain.handle(IPC.backfillPriceHistory, async (_e, assetId: string) => {
    const asset = repo.listAssets().find((a) => a.id === assetId);
    if (!asset) return { resolved: false, added: 0, error: "Asset not found." };
    if (!asset.symbol) return { resolved: false, added: 0, error: "This holding has no ticker symbol." };
    // Earliest lot date = when the security was first owned.
    const lots = repo.investmentTxnsForAsset(assetId).filter((l) => l.deletedAt == null);
    if (lots.length === 0) return { resolved: false, added: 0, error: "No transactions for this holding yet." };
    const startDate = lots.reduce((min, l) => (l.date < min ? l.date : min), lots[0].date);
    const existingDates = repo
      .valuationsForAsset(assetId)
      .filter((v) => v.deletedAt == null)
      .map((v) => v.asOfDate);
    return backfillMonthlyHistory({ assetId, symbol: asset.symbol, startDate, existingDates });
  });

  ipcMain.handle(IPC.lookupSecuritySymbol, (_e, query: string) => lookupSymbols(query));
  ipcMain.handle(IPC.fetchPriceForDate, (_e, symbol: string, dateISO: string) =>
    fetchPriceOnDate(symbol, dateISO)
  );

  ipcMain.handle(IPC.listCategories, () => repo.listCategories());
  ipcMain.handle(IPC.createCategory, (_e, input: NewCategoryInput) =>
    repo.createCategory(input)
  );
  ipcMain.handle(IPC.updateCategory, (_e, input: UpdateCategoryInput) =>
    repo.updateCategory(input)
  );
  ipcMain.handle(IPC.deleteCategory, (_e, id: string) => repo.deleteCategory(id));
  ipcMain.handle(IPC.getCategoryUsage, () => repo.categoryUsageCounts());

  ipcMain.handle(IPC.getLedger, (_e, accountId: string) => {
    return buildLedgerCached(accountId);
  });

  // Windowed ledger for very large accounts: a count plus a page slice. The
  // full ledger is built once and cached (invalidated on any mutation), so pages
  // are cheap and preserve buildLedger's exact ordering + running balances.
  ipcMain.handle(
    IPC.getLedgerCount,
    (_e, accountId: string, dateFrom?: string | null, dateTo?: string | null): number => {
      return filterLedgerByDate(buildLedgerCached(accountId), dateFrom, dateTo).length;
    }
  );

  ipcMain.handle(
    IPC.getLedgerPage,
    (
      _e,
      accountId: string,
      offset: number,
      limit: number,
      sort?: { colId: string; dir: "asc" | "desc" } | null,
      dateFrom?: string | null,
      dateTo?: string | null
    ): LedgerRow[] => {
      const built = filterLedgerByDate(buildLedgerCached(accountId), dateFrom, dateTo);
      // Default (no sort or Date asc): the natural chronological order buildLedger
      // already produced — slice directly. Otherwise sort a COPY by the requested
      // column. Each row keeps its true (chronological) running balance, matching
      // how a client-side sort behaves (it reorders rows, not the balances).
      const rows = sort && !(sort.colId === "date" && sort.dir === "asc")
        ? sortLedgerRows(built, sort.colId, sort.dir, accountId)
        : built;
      const start = Math.max(0, Math.floor(offset));
      const end = Math.min(rows.length, start + Math.max(0, Math.floor(limit)));
      return rows.slice(start, end);
    }
  );

  ipcMain.handle(IPC.tradeInfoByTxnIds, (_e, txnIds: string[]) => {
    const map = repo.tradeInfoByTxnId(txnIds);
    // Map isn't part of our JSON-friendly contract; return a plain record.
    return Object.fromEntries(map);
  });

  ipcMain.handle(IPC.createTransaction, (_e, input: NewTransactionInput) => {
    const result = validateTransaction(input);
    if (!result.ok) throw new Error(result.errors.join(" "));
    return repo.createTransaction(input);
  });

  ipcMain.handle(IPC.updateTransaction, (_e, input: UpdateTransactionInput) => {
    repo.updateTransaction(input);
  });

  ipcMain.handle(IPC.deleteTransaction, (_e, id: string) => {
    repo.deleteTransaction(id);
  });

  ipcMain.handle(IPC.cancelPendingTransaction, (_e, id: string) => {
    repo.cancelPendingTransaction(id);
  });

  ipcMain.handle(IPC.buildLoanPaymentSplit, (_e, txId: string) =>
    repo.buildLoanPaymentSplit(txId)
  );

  // Bulk transaction ops (single undo step each).
  ipcMain.handle(IPC.bulkDeleteTransactions, (_e, ids: string[]) =>
    repo.bulkDeleteTransactions(ids)
  );
  ipcMain.handle(IPC.bulkUpdateTransactions, (_e, updates: UpdateTransactionInput[]) =>
    repo.bulkUpdateTransactions(updates)
  );
  ipcMain.handle(IPC.reconcileAccount, (_e, input: ReconcileInput) => {
    // A reconcile action counts as a nag event (like an AI usage) for the
    // unlicensed purchase splash.
    recordAiUsage();
    return repo.reconcileAccount(input);
  });
  ipcMain.handle(IPC.setTransactionsReconciled, (_e, ids: string[], accountId: string, reconciled: boolean) =>
    repo.setTransactionsReconciled(ids, accountId, reconciled)
  );

  // Undo / redo.
  ipcMain.handle(IPC.undo, () => undoJournal.undo());
  ipcMain.handle(IPC.redo, () => undoJournal.redo());
  ipcMain.handle(IPC.getUndoState, () => undoJournal.undoState());

  // ---- Charts (M3) ----

  ipcMain.handle(IPC.getAggregateData, (): AggregateData => {
    return {
      accounts: repo.listAccounts(),
      categories: repo.listCategories(),
      transactions: repo.allTransactions(),
      splits: repo.allSplits(),
    };
  });

  // ---- Recurring rules + projection (M4) ----

  ipcMain.handle(IPC.listRecurringRules, () => repo.listRecurringRules());
  ipcMain.handle(IPC.createRecurringRule, (_e, input: NewRecurringRuleInput) =>
    repo.createRecurringRule(input)
  );
  ipcMain.handle(IPC.updateRecurringRule, (_e, input: UpdateRecurringRuleInput) =>
    repo.updateRecurringRule(input)
  );
  ipcMain.handle(IPC.deleteRecurringRule, (_e, id: string) => repo.deleteRecurringRule(id));

  // Installment / BNPL plans.
  ipcMain.handle(IPC.listLoanPlans, (_e, accountId: string) => repo.listLoanPlans(accountId));
  ipcMain.handle(IPC.createLoanPlan, (_e, input: NewLoanPlanInput) => repo.createLoanPlan(input));
  ipcMain.handle(IPC.updateLoanPlan, (_e, input: UpdateLoanPlanInput) => repo.updateLoanPlan(input));
  ipcMain.handle(IPC.deleteLoanPlan, (_e, id: string) => repo.deleteLoanPlan(id));
  ipcMain.handle(IPC.planBalances, (_e, accountId: string) => repo.planBalances(accountId));
  ipcMain.handle(IPC.planLedger, (_e, planId: string) => repo.planLedger(planId));
  ipcMain.handle(IPC.planLastInterestCategory, (_e, accountId: string) =>
    repo.lastInterestCategoryForAccount(accountId)
  );
  ipcMain.handle(IPC.planHasPurchase, (_e, planId: string) => repo.planHasPurchaseTransaction(planId));
  ipcMain.handle(IPC.recordPlanPurchase, (_e, input: RecordPlanPurchaseInput) =>
    repo.recordPlanPurchase(input)
  );
  ipcMain.handle(IPC.adjustPlan, (_e, input: AdjustPlanInput) => repo.adjustPlan(input));

  ipcMain.handle(
    IPC.getProjection,
    (_e, accountId: string, horizonMonths: number): AccountProjection => {
      const account = repo.listAccounts().find((a) => a.id === accountId);
      if (!account) throw new Error(`Account not found: ${accountId}`);
      const actuals = repo.transactionsForAccount(accountId);
      const rules = repo.listRecurringRules();
      const today = todayIso();
      const horizonEnd = addMonthsISO(today, horizonMonths);
      return {
        rows: projectLedger(account, actuals, rules, today, horizonEnd),
        forecast: balanceForecast(account, actuals, rules, today, horizonMonths),
      };
    }
  );

  // ---- Import (M5) ----

  ipcMain.handle(IPC.openImportFile, async () => {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const { canceled, filePaths } = await dialog.showOpenDialog(win!, {
      title: "Import Transactions",
      properties: ["openFile"],
      filters: [
        { name: "Bank Files", extensions: ["csv", "ofx", "qfx", "qbo", "qif", "xlsx", "xls"] },
        { name: "CSV", extensions: ["csv"] },
        { name: "Excel", extensions: ["xlsx", "xls", "xlsm", "xlsb"] },
        { name: "OFX", extensions: ["ofx", "qfx", "qbo"] },
        { name: "QIF", extensions: ["qif"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (canceled || filePaths.length === 0) return null;
    const filePath = filePaths[0];
    // Excel workbooks are binary: parse the first sheet into a grid the renderer
    // reuses via the CSV column-mapping flow. Text formats return their content.
    if (isExcelFile(filePath)) {
      const bytes = new Uint8Array(readFileSync(filePath));
      const grid = excelToGrid(bytes);
      return { fileName: basename(filePath), text: "", grid };
    }
    const text = readFileSync(filePath, "utf8");
    return { fileName: basename(filePath), text };
  });

  // ---- Paycheck PDF import (Phase 2) ----
  ipcMain.handle(IPC.importPaycheckPdf, async () => {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const { canceled, filePaths } = await dialog.showOpenDialog(win!, {
      title: "Import Paycheck Stub (PDF)",
      properties: ["openFile"],
      filters: [
        { name: "PDF", extensions: ["pdf"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (canceled || filePaths.length === 0) return null;
    const filePath = filePaths[0];
    const bytes = new Uint8Array(readFileSync(filePath));
    const text = await extractPdfText(bytes);
    const parsed = parsePaycheckText(text);
    return {
      fileName: basename(filePath),
      employer: parsed.employer,
      date: parsed.date,
      grossCents: parsed.grossCents,
      netCents: parsed.netCents,
      deductions: parsed.deductions,
      unresolvedLabels: parsed.unresolvedLabels,
      rawText: text,
    };
  });

  ipcMain.handle(IPC.commitImport, (_e, accountId: string, rows: ParsedRow[]) => {
    // Dedupe against what's already in the account, then bulk insert.
    const existing = repo.importIdsForAccount(accountId);
    // Auto-categorize by matching a prior transaction's payee (most recent wins).
    const catByPayee = repo.categoryByPayee();
    const normPayee = (p: string | null | undefined) =>
      (p ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    const inputs: NewTransactionInput[] = [];
    for (const row of rows) {
      const tx = rowToTransaction(row, accountId);
      if (tx.importId && existing.has(tx.importId)) continue;
      // Only infer a category for plain (non-transfer) transactions that don't
      // already carry one; a matching prior payee sets it, else it stays null.
      const isTransfer = tx.fromAccountId != null && tx.toAccountId != null;
      if (!isTransfer && tx.categoryId == null) {
        const match = catByPayee.get(normPayee(tx.payee));
        if (match) tx.categoryId = match;
      }
      inputs.push(tx);
    }
    return repo.createTransactionsBulk(inputs);
  });

  // ---- PDF statement import ----
  // Open a PDF and return its extracted text layer (parsing happens in the
  // renderer via the pure heuristic parser). Empty text => likely a scanned PDF.
  ipcMain.handle(IPC.openImportPdf, async () => {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const { canceled, filePaths } = await dialog.showOpenDialog(win!, {
      title: "Import Transactions (PDF)",
      properties: ["openFile"],
      filters: [
        { name: "PDF", extensions: ["pdf"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (canceled || filePaths.length === 0) return null;
    const filePath = filePaths[0];
    const bytes = new Uint8Array(readFileSync(filePath));
    const text = await extractPdfText(bytes);
    return { fileName: basename(filePath), text };
  });

  // Opt-in AI extraction: send statement text to the configured provider and get
  // back signed rows (statement convention). Never throws to the renderer — it
  // returns an { ok, rows, error } result so the UI can show a friendly message.
  ipcMain.handle(IPC.extractTransactionsAI, async (_e, text: string, isLiability: boolean) => {
    try {
      const rows = await extractTransactions(text, isLiability);
      // One AI import = one AI usage for the nag counter.
      recordAiUsage();
      return { ok: true, rows };
    } catch (err) {
      return { ok: false, rows: [], error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ---- Export (M6) ----

  const documents = () => join(homedir(), "Documents");

  ipcMain.handle(
    IPC.saveTextFile,
    async (_e, defaultName: string, content: string, ext: string) => {
      const win = BrowserWindow.getFocusedWindow() ?? undefined;
      const { canceled, filePath } = await dialog.showSaveDialog(win!, {
        title: "Export",
        defaultPath: join(documents(), `${defaultName}.${ext}`),
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      });
      if (canceled || !filePath) return false;
      writeFileSync(filePath, content, "utf8");
      return true;
    }
  );

  ipcMain.handle(
    IPC.saveDataUrl,
    async (_e, defaultName: string, dataUrl: string, ext: string) => {
      const win = BrowserWindow.getFocusedWindow() ?? undefined;
      const { canceled, filePath } = await dialog.showSaveDialog(win!, {
        title: "Export Chart",
        defaultPath: join(documents(), `${defaultName}.${ext}`),
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      });
      if (canceled || !filePath) return false;
      const base64 = dataUrl.replace(/^data:.*;base64,/, "");
      writeFileSync(filePath, Buffer.from(base64, "base64"));
      return true;
    }
  );

  ipcMain.handle(IPC.exportPdf, async (_e, defaultName: string, html: string) => {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(win!, {
      title: "Export as PDF",
      defaultPath: join(documents(), `${defaultName}.pdf`),
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (canceled || !filePath) return false;
    const pdf = await renderHtmlToPdf(html);
    writeFileSync(filePath, pdf);
    return true;
  });

  ipcMain.handle(IPC.printLedger, async (_e, html: string) => {
    await printHtml(html);
  });

  // ---- Accounts/Categories JSON data exchange ----

  ipcMain.handle(IPC.openJsonFile, async () => {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const { canceled, filePaths } = await dialog.showOpenDialog(win!, {
      title: "Import Accounts / Categories",
      properties: ["openFile"],
      filters: [
        { name: "JSON", extensions: ["json"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (canceled || filePaths.length === 0) return null;
    const filePath = filePaths[0];
    return { fileName: basename(filePath), text: readFileSync(filePath, "utf8") };
  });

  ipcMain.handle(IPC.getData, () => repo.exportData());

  ipcMain.handle(IPC.importData, (_e, data: DataBundle) => repo.importData(data));

  // ---- AI: payee similarity for de-duplication ----
  ipcMain.handle(
    IPC.arePairSimilar,
    (
      _e,
      aPayee: string | null,
      aMemo: string | null,
      bPayee: string | null,
      bMemo: string | null,
      useAI?: boolean
    ) => arePairSimilar(aPayee, aMemo, bPayee, bMemo, useAI ?? true)
  );
  ipcMain.handle(IPC.isAiAvailable, () => isAiAvailable());
  // Renderer-initiated AI operations (e.g. a de-dupe scan) record one usage for
  // the nag counter. Main-process AI ops (PDF extract) call recordAiUsage directly.
  ipcMain.handle(IPC.recordAiUsage, () => recordAiUsage());

  // ---- Database management (File menu) ----
  ipcMain.handle(IPC.dbNew, () => dbNew());
  ipcMain.handle(IPC.dbOpen, () => dbOpen());
  ipcMain.handle(IPC.dbOpenDefault, () => dbOpenDefault());
  ipcMain.handle(IPC.dbSaveAs, () => dbSaveAs());
  ipcMain.handle(IPC.dbBackup, () => dbBackup());
  ipcMain.handle(IPC.dbRestore, () => dbRestore());
  ipcMain.handle(IPC.dbCurrentName, () => currentDbName());
}

/** Render standalone HTML to a PDF buffer using an offscreen window. */
async function renderHtmlToPdf(html: string): Promise<Buffer> {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  try {
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    const data = await win.webContents.printToPDF({
      printBackground: true,
      margins: { marginType: "default" },
      pageSize: "Letter",
    });
    return data;
  } finally {
    win.destroy();
  }
}

/** Load HTML into a hidden window and invoke the system print dialog. */
async function printHtml(html: string): Promise<void> {
  const win = new BrowserWindow({ show: false });
  await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  win.webContents.print({ silent: false, printBackground: true }, () => {
    win.destroy();
  });
}
