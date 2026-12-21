import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "ag-grid-community/styles/ag-grid.css";
import "ag-grid-community/styles/ag-theme-alpine.css";
import type {
  Account,
  AccountBalance,
  AccountWorth,
  Category,
  LedgerRow,
  NewAccountInput,
  NewCategoryInput,
  NewRecurringRuleInput,
  RecurringRule,
  NewTransactionInput,
  UpdateAccountInput,
  NewSplitInput,
  Transaction,
  TransactionSplit,
  NewTradeInput,
  PaycheckInput,
} from "./shared/types";
import { displaySign, formatCents } from "./core/money";
import { isReconciledForAccount } from "./core/reconcile";
import { ledgerToHtml } from "./core/export/html";
import { LedgerGrid, type LedgerSort } from "./components/LedgerGrid";
import { GlobeIcon } from "./components/GlobeIcon";
import type { CategoryChoice } from "./components/CategoryAccountEditor";
import { NewAccountDialog } from "./components/NewAccountDialog";
import { SplitEditorDialog } from "./components/SplitEditorDialog";
import { NewTransactionDialog } from "./components/NewTransactionDialog";
import { PaycheckDialog } from "./components/PaycheckDialog";
import { buildPaycheckTransactions, isPaycheckSplit, reconstructPaycheckInput } from "./core/paycheck";
import { NewInvestmentDialog } from "./components/NewInvestmentDialog";
import { HoldingsPanel } from "./components/HoldingsPanel";
import { PlansPanel } from "./components/PlansPanel";
import { PlanPaymentDialog } from "./components/PlanPaymentDialog";
import { AdjustPlanDialog } from "./components/AdjustPlanDialog";
import { AssetHoldingsPanel } from "./components/AssetHoldingsPanel";
import { NetWorthReport } from "./components/NetWorthReport";
import { CategoryReport } from "./components/CategoryReport";
import { ReconcileDialog } from "./components/ReconcileDialog";
import type { ReconcileInput } from "./shared/types";
import { AssetRecordDialog, type AssetRecordSubmit } from "./components/AssetRecordDialog";
import { mergeAssetMeta } from "./core/assetRecord";
import { MICRO } from "./shared/types";
import type { Asset } from "./shared/types";
import { CategoriesDialog } from "./components/CategoriesDialog";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { DedupeDialog } from "./components/DedupeDialog";
import { resolveDuplicatePairs, type DuplicatePair } from "./core/dedupe";
import { SearchDialog } from "./components/SearchDialog";
import { SearchResults } from "./components/SearchResults";
import type { SearchCriteria } from "./core/search";
import type { AggregateData } from "./shared/types";
import { ImportDialog } from "./components/ImportDialog";
import { InvestmentImportDialog } from "./components/InvestmentImportDialog";
import { ExportDialog } from "./components/ExportDialog";
import { ChartsPanel } from "./components/ChartsPanel";
import { ProjectionPanel } from "./components/ProjectionPanel";
import { RecurringRulesDialog } from "./components/RecurringRulesDialog";
import { ContextMenu } from "./components/ContextMenu";
import type { ContextMenuItem } from "./components/ContextMenu";
import { categoryOptions } from "./core/categories";
import { ViewAccountDialog } from "./components/ViewAccountDialog";
import { EditAccountDialog } from "./components/EditAccountDialog";

export function App() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balances, setBalances] = useState<AccountBalance[]>([]);
  const [worth, setWorth] = useState<AccountWorth[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [ledger, setLedger] = useState<LedgerRow[]>([]);
  // Large-account (infinite row model) support: when a ledger exceeds this many
  // rows, the grid pages rows in via getLedgerPage instead of loading all of them.
  const LEDGER_INFINITE_THRESHOLD = 5000;
  const [ledgerCount, setLedgerCount] = useState<number | null>(null);
  const [ledgerInfinite, setLedgerInfinite] = useState(false);
  const [ledgerBumpKey, setLedgerBumpKey] = useState(0);
  const [ledgerHasReconciled, setLedgerHasReconciled] = useState(false);
  // Main-ledger sort, kept for the session so switching accounts preserves the
  // column and direction. Each launch starts with date, newest first.
  const [ledgerSort, setLedgerSort] = useState<LedgerSort | null>({ colId: "date", dir: "desc" });
  // Ledger date-range filter (toolbar). Defaults: Jan 1 of the current year → today.
  const [ledgerFrom, setLedgerFrom] = useState<string>(
    () => `${new Date().getFullYear()}-01-01`
  );
  const [ledgerTo, setLedgerTo] = useState<string>(() => {
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${mm}-${dd}`;
  });
  const [showAccountDialog, setShowAccountDialog] = useState(false);
  const [showTxDialog, setShowTxDialog] = useState(false);
  const [showPaycheckDialog, setShowPaycheckDialog] = useState(false);
  // Asset-account record entry (Buy/Sell/Lost) + the account's held items.
  const [showAssetRecord, setShowAssetRecord] = useState(false);
  const [showNetWorth, setShowNetWorth] = useState(false);
  const [showCategoryReport, setShowCategoryReport] = useState(false);
  const [showReconcile, setShowReconcile] = useState(false);
  const [heldAssets, setHeldAssets] = useState<Asset[]>([]);
  const [holdingsReloadKey, setHoldingsReloadKey] = useState(0);
  // For investment accounts, which entry form to show: a chooser first, then
  // either the trade dialog or the regular cash/transfer transaction dialog.
  const [invTxMode, setInvTxMode] = useState<"choose" | "trade" | "cash">("choose");
  const [showCategoriesDialog, setShowCategoriesDialog] = useState(false);
  // Usage counts per category id (only non-zero). Categories with no usage can be
  // deleted from the Categories editor. Loaded when the editor opens.
  const [categoryUsage, setCategoryUsage] = useState<Record<string, number>>({});
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [showInvestmentImport, setShowInvestmentImport] = useState(false);
  // For investment accounts, importing can add either cash-side transactions or
  // investment (trade) history. When true, a small chooser asks which one.
  const [showImportChooser, setShowImportChooser] = useState(false);
  // Installment/BNPL account whose "Apply payment" dialog is open (null = closed).
  const [planPaymentFor, setPlanPaymentFor] = useState<Account | null>(null);
  // Installment/BNPL account whose "Adjust plan…" dialog is open (null = closed).
  // Picker mode: the dialog lists the account's plans so the user chooses one.
  const [adjustPlanFor, setAdjustPlanFor] = useState<Account | null>(null);
  // An existing transaction being categorized into an installment account: the
  // installment account + the transaction to rewrite as a plan-attributed split.
  const [planApplyExisting, setPlanApplyExisting] = useState<{
    account: Account;
    tx: { id: string; amountCents: number; date: string; fromAccountId: string | null };
    /**
     * When true, the transaction was freshly created by the New Transaction flow
     * purely to seed this dialog, so canceling should back it out (delete it).
     * The imported/existing-transaction path leaves this false so Cancel keeps the
     * transaction untouched.
     */
    deleteOnCancel?: boolean;
  } | null>(null);
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [showCharts, setShowCharts] = useState(false);
  const [showProjection, setShowProjection] = useState(false);
  // Transaction search: dialog visibility, and the results snapshot (whole-DB
  // aggregate data) + criteria driving the results modal.
  const [showSearchDialog, setShowSearchDialog] = useState(false);
  const [searchData, setSearchData] = useState<AggregateData | null>(null);
  const [searchCriteria, setSearchCriteria] = useState<SearchCriteria | null>(null);
  const [showRecurring, setShowRecurring] = useState(false);
  const [recurringSeed, setRecurringSeed] = useState<Partial<NewRecurringRuleInput> | null>(null);
  // Right-click context menu over a ledger cell.
  const [ledgerMenu, setLedgerMenu] = useState<{
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [dark, setDark] = useState(false);
  // Persisted ledger column widths (colId -> px), loaded from settings.
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  // Persisted forecast (projection) ledger column widths (colKey -> px).
  const [forecastColumnWidths, setForecastColumnWidths] = useState<Record<string, number>>({});
  // Width (px) of the accounts sidebar, adjustable via the draggable divider.
  const [sidebarWidth, setSidebarWidth] = useState<number>(260);
  // Print/PDF font options, kept in a ref for the once-registered print handler.
  const printFontRef = useRef<{ font?: string; size?: number }>({});
  // Transaction id staged for deletion, pending user confirmation.
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  // Transaction ids staged for bulk deletion (from a multi-row selection),
  // pending user confirmation. Null = no bulk-delete prompt showing.
  const [pendingBulkDelete, setPendingBulkDelete] = useState<string[] | null>(null);
  // Currently selected transaction rows in the ledger grid (for menu Delete).
  const [selectedTxIds, setSelectedTxIds] = useState<string[]>([]);
  // Transaction ids staged for un-reconcile (on the selected account's side), pending confirm.
  const [pendingUnreconcile, setPendingUnreconcile] = useState<string[] | null>(null);
  // A simple OK-only error dialog message (null = hidden).
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // De-duplication review: confirmed duplicate pairs + the current index, plus a
  // "scanning…" flag while the (possibly AI-backed) similarity check runs.
  const [dedupePairs, setDedupePairs] = useState<DuplicatePair[]>([]);
  const [dedupeIndex, setDedupeIndex] = useState(0);
  const [dedupeScanning, setDedupeScanning] = useState(false);
  // Split legs (per transaction id) for the scanned pairs, so the review dialog
  // can show "Split" in the Category line. The scanned account id orients the
  // To/From label for transfers.
  const [dedupeSplits, setDedupeSplits] = useState<Map<string, TransactionSplit[]>>(
    new Map()
  );
  const [dedupeAccountId, setDedupeAccountId] = useState<string | null>(null);
  // When AI is available and responding, we first ask the user whether to use it
  // for this de-dupe pass. Null = no prompt showing.
  const [dedupeAskAI, setDedupeAskAI] = useState(false);
  // Right-click account context menu + view/edit account dialogs.
  const [accountMenu, setAccountMenu] = useState<{ x: number; y: number; account: Account; canDelete: boolean } | null>(
    null
  );
  const [pendingAccountDelete, setPendingAccountDelete] = useState<Account | null>(null);
  const [viewAccount, setViewAccount] = useState<Account | null>(null);
  const [editAccount, setEditAccount] = useState<Account | null>(null);
  // Split editor: transaction id + its signed total on the selected account + seed legs.
  const [splitEditor, setSplitEditor] = useState<{
    txId: string;
    account: Account; // the account the split is owned by (may differ from `selected`)
    signedTotalCents: number;
    initialSplits: NewSplitInput[];
    readOnly: boolean;
    fromAccountName?: string;
    /** Called after a successful save (refresh ledger/search as appropriate). */
    onSaved?: () => void | Promise<void>;
    /**
     * Called when the editor is cancelled (not saved). Used to back out a
     * transaction that was created only to seed this editor (e.g. a new transfer
     * into a loan account), so canceling removes it and scrubs the undo log.
     * Omitted for editors opened on pre-existing transactions.
     */
    onCancel?: () => void | Promise<void>;
  } | null>(null);
  // A paycheck-shaped split opens the full Paycheck editor instead of the generic
  // split editor: editable on the owning (deposit) side, read-only on the TO side.
  const [paycheckEditor, setPaycheckEditor] = useState<{
    txId: string;
    initialInput: PaycheckInput;
    readOnly: boolean;
    onSaved?: () => void | Promise<void>;
  } | null>(null);
  // A pending category/transfer change on a SPLIT row, awaiting confirmation
  // (applying it discards the split legs).
  const [pendingSplitChange, setPendingSplitChange] = useState<{
    id: string;
    choice: CategoryChoice;
  } | null>(null);

  const selected = useMemo(
    () => accounts.find((a) => a.id === selectedId) ?? null,
    [accounts, selectedId]
  );

  const balanceMap = useMemo(() => {
    const m = new Map<string, number>();
    balances.forEach((b) => m.set(b.accountId, b.balanceCents));
    return m;
  }, [balances]);

  // Net worth per account (cash + holdings); used for investment/asset accounts
  // in the sidebar so a pure-holdings account shows its value, not $0 cash.
  const worthMap = useMemo(() => {
    const m = new Map<string, number>();
    worth.forEach((w) => m.set(w.accountId, w.worthCents));
    return m;
  }, [worth]);

  // Distinct prior payees and memos from the current account's ledger, most
  // recent first, for the New Transaction autocomplete. Sourced from the loaded
  // ledger rows (transactions in the selected account).
  const payeeSuggestions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (let i = ledger.length - 1; i >= 0; i--) {
      const p = ledger[i].transaction?.payee?.trim();
      if (p && !seen.has(p.toLowerCase())) {
        seen.add(p.toLowerCase());
        out.push(p);
      }
    }
    return out;
  }, [ledger]);

  const memoSuggestions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (let i = ledger.length - 1; i >= 0; i--) {
      const m = ledger[i].transaction?.memo?.trim();
      if (m && !seen.has(m.toLowerCase())) {
        seen.add(m.toLowerCase());
        out.push(m);
      }
    }
    return out;
  }, [ledger]);

  const refreshAccounts = useCallback(async () => {
    const [list, bals, worths] = await Promise.all([
      window.ledger.listAccounts(),
      window.ledger.getAllBalances(),
      window.ledger.getAllWorth(),
    ]);
    setAccounts(list);
    setBalances(bals);
    setWorth(worths);
    setSelectedId((cur) => cur ?? list[0]?.id ?? null);
  }, []);

  const refreshCategories = useCallback(async () => {
    setCategories(await window.ledger.listCategories());
  }, []);

  const ledgerFromRef = useRef(ledgerFrom);
  ledgerFromRef.current = ledgerFrom;
  const ledgerToRef = useRef(ledgerTo);
  ledgerToRef.current = ledgerTo;

  const refreshLedger = useCallback(async (accountId: string) => {
    // Decide between the client-side (small) and infinite (large) paths using a
    // cheap count. If the count/paging API is unavailable or errors for any
    // reason, fall back to loading the full ledger so the grid still renders.
    const from = ledgerFromRef.current || null;
    const to = ledgerToRef.current || null;
    let count: number | null = null;
    try {
      if (typeof window.ledger.getLedgerCount === "function") {
        count = await window.ledger.getLedgerCount(accountId, from, to);
      }
    } catch {
      count = null;
    }
    if (count != null && count > LEDGER_INFINITE_THRESHOLD) {
      // Large account: page rows in on demand. Don't load all rows into state.
      setLedgerCount(count);
      setLedgerInfinite(true);
      setLedger([]);
      let firstPage: LedgerRow[] = [];
      try {
        firstPage = await window.ledger.getLedgerPage(accountId, 0, 500, null, from, to);
      } catch {
        firstPage = [];
      }
      setLedgerHasReconciled(
        firstPage.some(
          (r) => r.kind === "transaction" && r.transaction != null && (r.transaction.reconciled ?? 0) !== 0
        )
      );
      setLedgerBumpKey((k) => k + 1);
    } else {
      // Small account (or count unavailable): classic full load (filtered in the
      // renderer by the toolbar date range).
      setLedgerInfinite(false);
      setLedgerCount(count);
      setLedger(await window.ledger.getLedger(accountId));
    }
  }, []);

  // Re-load the ledger when the toolbar date range changes (for the selected
  // account). Client-side rows are additionally filtered in the render.
  useEffect(() => {
    if (selectedId) void refreshLedger(selectedId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ledgerFrom, ledgerTo]);

  // Client-side (small account) ledger filtered by the toolbar date range. The
  // opening row is dropped when a filter is active (matching the server path);
  // retained rows keep their true running balance.
  const filteredLedger = useMemo(() => {
    const from = ledgerFrom || null;
    const to = ledgerTo || null;
    if (!from && !to) return ledger;
    return ledger.filter((r) => {
      if (r.kind === "opening") return false;
      const d = r.transaction?.date ?? "";
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    });
  }, [ledger, ledgerFrom, ledgerTo]);

  // Scan the selected account for duplicate transactions and open the review
  // dialog on the first confirmed pair. `useAI` chooses AI-backed payee matching
  // vs. the deterministic exact/null fallback.
  const startDedupeScan = useCallback(async (useAI: boolean) => {
    const acct = selectedRef.current;
    if (!acct) return;
    // One AI-backed de-dupe scan = one AI usage for the purchase-nag counter.
    if (useAI) void window.ledger.recordAiUsage();
    setDedupeScanning(true);
    try {
      const rows = await window.ledger.getLedger(acct.id);
      const txns = rows
        .filter((r) => r.kind === "transaction" && r.transaction)
        .map((r) => r.transaction!);
      // Capture split legs per transaction so the review dialog can show "Split".
      const splitMap = new Map<string, TransactionSplit[]>();
      for (const r of rows) {
        if (r.transaction && r.isSplit && r.splits && r.splits.length > 0) {
          splitMap.set(r.transaction.id, r.splits);
        }
      }
      const pairs = await resolveDuplicatePairs(txns, (a, b) =>
        window.ledger.arePairSimilar(
          a.payee ?? null,
          a.memo ?? null,
          b.payee ?? null,
          b.memo ?? null,
          useAI
        )
      );
      if (pairs.length === 0) {
        setToast("No duplicate transactions found.");
        return;
      }
      setDedupeSplits(splitMap);
      setDedupeAccountId(acct.id);
      setDedupePairs(pairs);
      setDedupeIndex(0);
    } finally {
      setDedupeScanning(false);
    }
  }, []);

  // Entry point from the File menu: if AI is configured AND currently responding,
  // ask the user whether to use it; otherwise scan straight away with the
  // deterministic fallback (no prompt).
  const runDedupe = useCallback(async () => {
    const acct = selectedRef.current;
    if (!acct) return;
    setDedupeScanning(true);
    let available = false;
    try {
      available = await window.ledger.isAiAvailable();
    } finally {
      setDedupeScanning(false);
    }
    if (available) {
      setDedupeAskAI(true); // show the "Use AI?" prompt; scan starts on choice
    } else {
      void startDedupeScan(false);
    }
  }, [startDedupeScan]);

  // Delete the chosen duplicate, refresh, and advance to the next pair.
  const handleDedupeDelete = useCallback(
    async (id: string) => {
      await window.ledger.deleteTransaction(id);
      await refreshAccounts();
      if (selectedRef.current) await refreshLedger(selectedRef.current.id);
      setDedupeIndex((i) => i + 1);
    },
    [refreshAccounts, refreshLedger]
  );

  const handleDedupeSkip = useCallback(() => setDedupeIndex((i) => i + 1), []);

  const closeDedupe = useCallback(() => {
    setDedupePairs([]);
    setDedupeIndex(0);
  }, []);

  // When every duplicate pair has been reviewed, end the pass with a summary.
  useEffect(() => {
    if (dedupePairs.length > 0 && dedupeIndex >= dedupePairs.length) {
      setToast("Finished reviewing duplicates.");
      setDedupePairs([]);
      setDedupeIndex(0);
    }
  }, [dedupeIndex, dedupePairs.length]);

  // Refs hold the latest values so the once-registered menu listeners can read them.
  const selectedRef = useRef<Account | null>(null);
  const selectedTxIdsRef = useRef<string[]>([]);
  const ledgerRef = useRef<LedgerRow[]>([]);
  const seedFromTransactionRef = useRef<((t: Transaction) => Partial<NewRecurringRuleInput>) | null>(null);
  const categoriesRef = useRef<Category[]>([]);
  useEffect(() => {
    selectedRef.current = selected;
    // Enable/disable the account-entry menu items for the selection's type.
    window.ledger.notifyAccountType(selected?.type ?? null);
  }, [selected]);
  useEffect(() => {
    selectedTxIdsRef.current = selectedTxIds;
  }, [selectedTxIds]);
  useEffect(() => {
    ledgerRef.current = ledger;
  }, [ledger]);
  useEffect(() => {
    categoriesRef.current = categories;
  }, [categories]);

  const doPrint = useCallback(() => {
    const acct = selectedRef.current;
    if (!acct) return;
    const html = ledgerToHtml(acct, ledgerRef.current, categoriesRef.current, {
      font: printFontRef.current.font,
      sizePx: printFontRef.current.size,
    });
    void window.ledger.printLedger(html);
  }, []);

  // Export all accounts + categories to a JSON file.
  const doExportData = useCallback(async () => {
    try {
      const bundle = await window.ledger.getData();
      const json = JSON.stringify(bundle, null, 2);
      const ok = await window.ledger.saveTextFile("budgetlion-accounts-categories", json, "json");
      if (ok) {
        setToast(
          `Exported ${bundle.accounts.length} account(s), ${bundle.categories.length} category(ies), and ${bundle.recurringRules?.length ?? 0} recurring rule(s).`
        );
      }
    } catch (e) {
      setToast(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  // Import accounts + categories from a JSON file (upsert by id).
  const doImportData = useCallback(async () => {
    try {
      const opened = await window.ledger.openJsonFile();
      if (!opened) return;
      const parsed = JSON.parse(opened.text) as {
        accounts?: Account[];
        categories?: Category[];
        recurringRules?: RecurringRule[];
      };
      const bundle = {
        accounts: parsed.accounts ?? [],
        categories: parsed.categories ?? [],
        recurringRules: parsed.recurringRules ?? [],
      };
      const counts = await window.ledger.importData(bundle);
      await refreshAccounts();
      await refreshCategories();
      if (selectedRef.current) await refreshLedger(selectedRef.current.id);
      setToast(
        `Imported ${counts.accounts} account(s), ${counts.categories} category(ies), and ${counts.recurringRules} recurring rule(s).`
      );
    } catch (e) {
      setToast(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [refreshAccounts, refreshCategories, refreshLedger]);

  // Run a database lifecycle operation (New/Open/Save As/Restore) and, on
  // success, reload everything so the UI reflects the now-current database.
  const handleDbSwitch = useCallback(
    async (op: () => Promise<import("./shared/ipc").DbOpResult>, verb: string) => {
      const res = await op();
      if (res.canceled) return;
      if (!res.ok) {
        setToast(res.error ? `${verb} failed: ${res.error}` : `${verb} failed.`);
        return;
      }
      // The working database changed: reset selection and reload from scratch.
      setSelectedId(null);
      setLedger([]);
      await refreshAccounts();
      await refreshCategories();
      setToast(`${verb}: ${res.name ?? "database"}.`);
    },
    [refreshAccounts, refreshCategories]
  );

  // Backup keeps the same database open; just report success/failure.
  const handleDbBackup = useCallback(async () => {
    const res = await window.ledger.dbBackup();
    if (res.canceled) return;
    setToast(res.ok ? "Backup created." : `Backup failed: ${res.error ?? "unknown error"}`);
  }, []);

  // Apply the chosen ledger font/size to the grid via CSS variables, and remember
  // the print font/size for PDF/print export.
  function applyFontSettings(s: {
    ledgerFont?: string;
    ledgerFontSize?: number;
    printFont?: string;
    printFontSize?: number;
  }) {
    const root = document.documentElement;
    root.style.setProperty("--ledger-font", s.ledgerFont ? `"${s.ledgerFont}"` : "");
    root.style.setProperty("--ledger-font-size", s.ledgerFontSize ? `${s.ledgerFontSize}px` : "");
    printFontRef.current = { font: s.printFont, size: s.printFontSize };
  }

  // Initial load + theme + menu wiring. Menu listeners are registered ONCE.
  useEffect(() => {
    void refreshAccounts();
    void refreshCategories();
    void window.ledger.getSettings().then((s) => {
      const isDark = s.theme === "dark";
      document.body.classList.toggle("dark", isDark);
      setDark(isDark);
      if (s.ledgerColumnWidths) setColumnWidths(s.ledgerColumnWidths);
      if (s.forecastColumnWidths) setForecastColumnWidths(s.forecastColumnWidths);
      if (typeof s.sidebarWidth === "number" && s.sidebarWidth > 0) {
        setSidebarWidth(s.sidebarWidth);
      }
      applyFontSettings(s);
    });
    window.ledger.onSettingsChanged((s) => {
      const isDark = s.theme === "dark";
      document.body.classList.toggle("dark", isDark);
      setDark(isDark);
      applyFontSettings(s);
    });
    window.ledger.onMenuNewTransaction(() => {
      // Not available for installment/BNPL accounts (use Apply payment / Adjust plan).
      if (selectedRef.current && selectedRef.current.type !== "installment") {
        setInvTxMode("choose");
        setShowTxDialog(true);
      }
    });
    window.ledger.onMenuNewPaycheck(() => {
      // Not available for installment/BNPL accounts.
      if (selectedRef.current && selectedRef.current.type !== "installment") {
        setShowPaycheckDialog(true);
      }
    });
    window.ledger.onMenuNewAsset(() => {
      const acct = selectedRef.current;
      if (acct && acct.type === "asset") {
        void window.ledger.listAssets(acct.id).then((list) => {
          setHeldAssets(list);
          setShowAssetRecord(true);
        });
      }
    });
    window.ledger.onMenuNewAccount(() => setShowAccountDialog(true));
    window.ledger.onMenuNewCategory(() => setShowCategoriesDialog(true));
    window.ledger.onMenuDedupe(() => {
      if (selectedRef.current) void runDedupe();
    });
    window.ledger.onMenuDeleteTransaction(() => {
      const ids = selectedTxIdsRef.current;
      if (ids.length === 1) setPendingDeleteId(ids[0]);
      else if (ids.length > 1) setPendingBulkDelete(ids);
    });
    window.ledger.onMenuAddToRecurring(() => {
      const ids = selectedTxIdsRef.current;
      if (ids.length !== 1) {
        setErrorMessage("Select a single transaction to add to Recurring Rules.");
        return;
      }
      const t = ledgerRef.current.find((r) => r.transaction?.id === ids[0])?.transaction;
      if (!t) {
        setErrorMessage("Could not find the selected transaction.");
        return;
      }
      setRecurringSeed(seedFromTransactionRef.current?.(t) ?? null);
      setShowRecurring(true);
    });
    window.ledger.onMenuReconcile(() => {
      if (selectedRef.current) setShowReconcile(true);
    });
    window.ledger.onMenuImport(() => {
      const acct = selectedRef.current;
      if (!acct) return;
      startImport(acct);
    });
    window.ledger.onMenuExport(() => {
      if (selectedRef.current) setShowExportDialog(true);
    });
    window.ledger.onMenuPrint(() => doPrint());
    window.ledger.onMenuToggleCharts(() => setShowCharts((v) => !v));
    window.ledger.onMenuToggleForecast(() => setShowProjection((v) => !v));
    window.ledger.onMenuNetWorthReport(() => setShowNetWorth(true));
    window.ledger.onMenuCategoryReport(() => setShowCategoryReport(true));
    window.ledger.onMenuRecurring(() => {
      setRecurringSeed(null);
      setShowRecurring(true);
    });
    window.ledger.onMenuSearch(() => setShowSearchDialog(true));
    window.ledger.onMenuUndo(async () => {
      const ok = await window.ledger.undo();
      if (selectedRef.current) await refreshLedger(selectedRef.current.id);
      await refreshAccounts();
      setHoldingsReloadKey((k) => k + 1);
      setToast(ok ? "Undone." : "Nothing to undo.");
    });
    window.ledger.onMenuRedo(async () => {
      const ok = await window.ledger.redo();
      if (selectedRef.current) await refreshLedger(selectedRef.current.id);
      await refreshAccounts();
      setHoldingsReloadKey((k) => k + 1);
      setToast(ok ? "Redone." : "Nothing to redo.");
    });
    window.ledger.onMenuImportData(() => void doImportData());
    window.ledger.onMenuExportData(() => void doExportData());
    window.ledger.onMenuDbNew(() => void handleDbSwitch(() => window.ledger.dbNew(), "New database"));
    window.ledger.onMenuDbOpen(() => void handleDbSwitch(() => window.ledger.dbOpen(), "Opened"));
    window.ledger.onMenuDbOpenDefault(() =>
      void handleDbSwitch(() => window.ledger.dbOpenDefault(), "Opened")
    );
    window.ledger.onMenuDbSaveAs(() =>
      void handleDbSwitch(() => window.ledger.dbSaveAs(), "Saved as")
    );
    window.ledger.onMenuDbRestore(() =>
      void handleDbSwitch(() => window.ledger.dbRestore(), "Restored")
    );
    window.ledger.onMenuDbBackup(() => void handleDbBackup());
  }, [refreshAccounts, refreshCategories, doPrint, doImportData, doExportData]);

  // Persist ledger column widths to settings when the user resizes columns.
  const handleColumnWidthsChange = useCallback((widths: Record<string, number>) => {
    setColumnWidths(widths);
    void window.ledger.saveSettings({ ledgerColumnWidths: widths });
  }, []);

  // Persist forecast ledger column widths to settings.
  const handleForecastColumnWidthsChange = useCallback((widths: Record<string, number>) => {
    setForecastColumnWidths(widths);
    void window.ledger.saveSettings({ forecastColumnWidths: widths });
  }, []);

  // Run a search: snapshot the whole-DB aggregate data and open the results.
  const runSearch = useCallback(async (criteria: SearchCriteria) => {
    const data = await window.ledger.getAggregateData();
    setSearchData(data);
    setSearchCriteria(criteria);
    setShowSearchDialog(false);
  }, []);

  // After an edit in the results view, re-snapshot data and refresh the main UI.
  const reloadSearch = useCallback(async () => {
    setSearchData(await window.ledger.getAggregateData());
    await refreshAccounts();
    await refreshCategories();
    if (selectedRef.current) await refreshLedger(selectedRef.current.id);
  }, [refreshAccounts, refreshCategories, refreshLedger]);

  // Draggable divider between the accounts sidebar and the ledger panel.
  const SIDEBAR_MIN = 160;
  const SIDEBAR_MAX = 640;
  const sidebarDrag = useRef<{ startX: number; startWidth: number } | null>(null);

  const onSidebarDragMove = useCallback((e: MouseEvent) => {
    const d = sidebarDrag.current;
    if (!d) return;
    const next = Math.min(
      SIDEBAR_MAX,
      Math.max(SIDEBAR_MIN, d.startWidth + (e.clientX - d.startX))
    );
    setSidebarWidth(next);
  }, []);

  const onSidebarDragEnd = useCallback(() => {
    sidebarDrag.current = null;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    window.removeEventListener("mousemove", onSidebarDragMove);
    window.removeEventListener("mouseup", onSidebarDragEnd);
    // Persist the final width.
    setSidebarWidth((w) => {
      void window.ledger.saveSettings({ sidebarWidth: w });
      return w;
    });
  }, [onSidebarDragMove]);

  const startSidebarDrag = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      sidebarDrag.current = { startX: e.clientX, startWidth: sidebarWidth };
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      window.addEventListener("mousemove", onSidebarDragMove);
      window.addEventListener("mouseup", onSidebarDragEnd);
    },
    [sidebarWidth, onSidebarDragMove, onSidebarDragEnd]
  );

  // Clean up drag listeners if the app unmounts mid-drag.
  useEffect(() => onSidebarDragEnd, [onSidebarDragEnd]);

  useEffect(() => {
    if (selectedId) void refreshLedger(selectedId);
    else setLedger([]);
  }, [selectedId, refreshLedger]);

  const createAccount = useCallback(
    async (input: NewAccountInput) => {
      const created = await window.ledger.createAccount(input);
      setShowAccountDialog(false);
      await refreshAccounts();
      setSelectedId(created.id);
    },
    [refreshAccounts]
  );

  // Build a paycheck into its transaction(s) and persist them: the net-deposit
  // split (gross income + deduction legs) plus any separate employer-contribution
  // transfers. Refresh the ledger + balances afterward and toast on success.
  const createPaycheck = useCallback(
    async (input: PaycheckInput) => {
      const { transactions } = buildPaycheckTransactions(input);
      for (const tx of transactions) {
        await window.ledger.createTransaction(tx);
      }
      setShowPaycheckDialog(false);
      // Refresh the deposit account's ledger when it's the one on screen.
      if (selectedId) await refreshLedger(selectedId);
      await refreshAccounts();
      setHoldingsReloadKey((k) => k + 1); // 401k/HSA transfers may change holdings
      setToast(
        transactions.length > 1
          ? `Paycheck added (${transactions.length} transactions).`
          : "Paycheck added."
      );
    },
    [selectedId, refreshLedger, refreshAccounts]
  );

  // Persist a reconciliation: mark checked txns reconciled + create adjustments.
  const createReconcile = useCallback(
    async (input: ReconcileInput) => {
      const n = await window.ledger.reconcileAccount(input);
      setShowReconcile(false);
      if (selectedId) await refreshLedger(selectedId);
      await refreshAccounts();
      setToast(`Reconciled ${n} transaction${n === 1 ? "" : "s"}.`);
    },
    [selectedId, refreshLedger, refreshAccounts]
  );

  // Begin an import for the given account. Investment accounts can import either
  // cash-side transactions or investment (trade) history, so they get a small
  // chooser first; every other account type goes straight to the cash importer.
  const startImport = useCallback((acct: Account) => {
    if (acct.type === "investment") setShowImportChooser(true);
    else setShowImportDialog(true);
  }, []);
  const openAssetRecord = useCallback(async () => {
    if (!selected) return;
    setHeldAssets(await window.ledger.listAssets(selected.id));
    setShowAssetRecord(true);
  }, [selected]);

  // Persist a Buy/Sell/Lost asset record. Asset accounts are pure holdings (no
  // cash): Buy creates an item + seeds a valuation at the purchase price; Sell/
  // Lost record the disposal in metadata then soft-delete the item so it leaves
  // holdings (Lost = $0). Refresh holdings + net worth afterward.
  const createAssetRecord = useCallback(
    async (rec: AssetRecordSubmit) => {
      if (!selected) return;
      try {
        if (rec.action === "buy") {
          const metadata = mergeAssetMeta(null, {
            model: rec.model || null,
            serial: rec.serial || null,
            status: "held",
            purchasePriceCents: rec.purchasePriceCents,
            purchaseDate: rec.purchaseDate,
          });
          const asset = await window.ledger.createAsset({
            accountId: selected.id,
            name: rec.description,
            assetClass: rec.assetClass,
            metadata,
          });
          // Seed a valuation at the purchase price on the purchase date so the
          // item shows a market value immediately (editable via Edit Valuations).
          await window.ledger.recordValuation({
            assetId: asset.id,
            asOfDate: rec.purchaseDate,
            valueMicros: rec.purchasePriceCents * MICRO,
            source: "purchase",
          });
          setToast(`Added ${rec.description}.`);
        } else {
          // Sell or Lost: record disposal detail, then soft-delete the item.
          const item = heldAssets.find((a) => a.id === rec.assetId);
          const metadata = mergeAssetMeta(item?.metadata, {
            status: rec.action === "lost" ? "lost" : "sold",
            salePriceCents: rec.salePriceCents,
            saleDate: rec.saleDate,
          });
          await window.ledger.updateAsset({ id: rec.assetId, metadata });
          await window.ledger.deleteAsset(rec.assetId);
          setToast(rec.action === "lost" ? "Item marked lost." : "Sale recorded.");
        }
        setShowAssetRecord(false);
        await refreshAccounts(); // net worth changes
        setHoldingsReloadKey((k) => k + 1);
      } catch (e) {
        setToast(e instanceof Error ? e.message : "Could not save the asset record.");
      }
    },
    [selected, heldAssets, refreshAccounts]
  );

  // Record an investment trade (buy/sell/dividend/reinvest). Creates the linked
  // cash transaction in the main process; refresh ledger + balances afterward.
  const recordTrade = useCallback(
    async (input: NewTradeInput) => {
      await window.ledger.recordTrade(input);
      setShowTxDialog(false);
      if (selectedId) await refreshLedger(selectedId);
      await refreshAccounts(); // cash balance + holdings change
      setHoldingsReloadKey((k) => k + 1); // refresh the holdings panel
    },
    [selectedId, refreshLedger, refreshAccounts]
  );

  const addCategory = useCallback(
    async (input: NewCategoryInput) => {
      await window.ledger.createCategory(input);
      await refreshCategories();
    },
    [refreshCategories]
  );

  const updateCategoryFields = useCallback(
    async (id: string, patch: Partial<NewCategoryInput>) => {
      await window.ledger.updateCategory({ id, ...patch });
      await refreshCategories();
      // Categories affect ledger category display, so refresh the current ledger too.
      if (selectedId) await refreshLedger(selectedId);
    },
    [refreshCategories, refreshLedger, selectedId]
  );

  const refreshCategoryUsage = useCallback(async () => {
    setCategoryUsage(await window.ledger.getCategoryUsage());
  }, []);

  const deleteCategory = useCallback(
    async (id: string) => {
      try {
        await window.ledger.deleteCategory(id);
        await refreshCategories();
        await refreshCategoryUsage();
        if (selectedId) await refreshLedger(selectedId);
      } catch (e) {
        setToast(e instanceof Error ? e.message : "Could not delete category.");
      }
    },
    [refreshCategories, refreshCategoryUsage, refreshLedger, selectedId]
  );

  // Refresh usage counts each time the Categories editor opens so the trash
  // buttons reflect the current state.
  useEffect(() => {
    if (showCategoriesDialog) void refreshCategoryUsage();
  }, [showCategoriesDialog, refreshCategoryUsage]);

  // Persist edits from the Edit Account dialog.
  const saveAccount = useCallback(
    async (update: UpdateAccountInput) => {
      await window.ledger.updateAccount(update);
      setEditAccount(null);
      await refreshAccounts();
      if (selectedId) await refreshLedger(selectedId);
    },
    [refreshAccounts, refreshLedger, selectedId]
  );

  // Delete an empty account (confirmed). Clears selection if it was selected.
  const deleteAccountConfirmed = useCallback(async () => {
    const acct = pendingAccountDelete;
    if (!acct) return;
    setPendingAccountDelete(null);
    try {
      await window.ledger.deleteAccount(acct.id);
      if (selectedId === acct.id) setSelectedId(null);
      await refreshAccounts();
      setToast(`Deleted account “${acct.name}”.`);
    } catch (e) {
      setToast(e instanceof Error ? e.message : "Could not delete the account.");
    }
  }, [pendingAccountDelete, selectedId, refreshAccounts]);

  const handleEdit = useCallback(
    async (
      id: string,
      field: "date" | "payee" | "memo" | "amountCents" | "categoryId",
      value: unknown
    ) => {
      if (!selected) return;
      if (field === "amountCents") {
        // Grid provides the account-signed amount; persist the magnitude.
        // Direction (from/to) is preserved, so transfers are editable too (M2).
        await window.ledger.updateTransaction({ id, amountCents: Math.abs(Number(value)) });
      } else if (field === "categoryId") {
        await window.ledger.updateTransaction({ id, categoryId: (value as string) ?? null });
      } else {
        await window.ledger.updateTransaction({ id, [field]: value } as never);
      }
      await refreshLedger(selected.id);
      await refreshAccounts();
    },
    [selected, refreshLedger, refreshAccounts]
  );

  // Edits to the opening-balance ledger row update the account (not a transaction).
  const handleEditOpening = useCallback(
    async (field: "date" | "openingBalanceCents", value: unknown) => {
      if (!selected) return;
      if (field === "date") {
        await window.ledger.updateAccount({
          id: selected.id,
          openingBalanceDate: (value as string) || null,
        });
      } else {
        await window.ledger.updateAccount({
          id: selected.id,
          openingBalanceCents: Number(value),
        });
      }
      await refreshLedger(selected.id);
      await refreshAccounts();
    },
    [selected, refreshLedger, refreshAccounts]
  );

  // Open the split editor for a transaction viewed from `account`, seeding the
  // legs from existing splits, or (for a loan paydown transfer) an auto-computed
  // principal/interest split, else a single seed leg. `onSaved` refreshes the
  // caller's view. Shared by the main ledger and the Search results view.
  const openSplitEditor = useCallback(
    async (
      tx: Transaction,
      account: Account,
      isSplit: boolean,
      existingSplits: TransactionSplit[] | undefined,
      signedTotalCents: number,
      onSaved: () => void | Promise<void>,
      onCancel?: () => void | Promise<void>
    ) => {
      const isOwner = tx.fromAccountId === account.id || tx.toAccountId === account.id;
      const ownerFromId =
        tx.fromAccountId && tx.fromAccountId !== account.id
          ? tx.fromAccountId
          : tx.toAccountId && tx.toAccountId !== account.id
            ? tx.toAccountId
            : null;
      const fromAccountName = ownerFromId
        ? accounts.find((a) => a.id === ownerFromId)?.name
        : undefined;

      let initialSplits: NewSplitInput[];
      if (isSplit && existingSplits && existingSplits.length > 0) {
        initialSplits = existingSplits.map((s) => ({
          amountCents: s.amountCents,
          categoryId: s.categoryId,
          transferAccountId: s.transferAccountId,
          memo: s.memo,
        }));
      } else {
        const otherId =
          tx.fromAccountId && tx.toAccountId
            ? tx.fromAccountId === account.id
              ? tx.toAccountId
              : tx.fromAccountId
            : null;
        const otherAcct = otherId ? accounts.find((a) => a.id === otherId) : undefined;
        const paysDownLoan = otherAcct?.type === "loan" && signedTotalCents < 0;
        let autoSplits: NewSplitInput[] | null = null;
        if (isOwner && paysDownLoan) {
          try {
            const result = await window.ledger.buildLoanPaymentSplit(tx.id);
            autoSplits = result.splits;
            await refreshCategories();
          } catch {
            autoSplits = null;
          }
        }
        initialSplits =
          autoSplits ??
          [
            {
              amountCents: signedTotalCents,
              categoryId: otherId ? null : tx.categoryId,
              transferAccountId: otherId,
              memo: null,
            },
          ];
      }
      // A paycheck-shaped split (mixed-sign legs) opens the full Paycheck editor
      // instead of the generic split editor. Editable on the owning (deposit)
      // side; read-only when viewing the counterparty (TO) side.
      if (isSplit && existingSplits && isPaycheckSplit(existingSplits)) {
        const depositAccountId = isOwner
          ? account.id
          : tx.toAccountId ?? tx.fromAccountId ?? account.id;
        const initialInput = reconstructPaycheckInput(existingSplits, {
          date: tx.date,
          employer: tx.payee ?? "",
          depositAccountId,
          memo: tx.memo,
        });
        setPaycheckEditor({ txId: tx.id, initialInput, readOnly: !isOwner, onSaved });
        return;
      }

      setSplitEditor({
        txId: tx.id,
        account,
        signedTotalCents,
        initialSplits,
        readOnly: !isOwner,
        fromAccountName,
        onSaved,
        onCancel,
      });
    },
    [accounts, refreshCategories]
  );

  const createTransaction = useCallback(
    async (input: NewTransactionInput) => {
      const created = await window.ledger.createTransaction(input);
      setShowTxDialog(false);
      if (selectedId) await refreshLedger(selectedId);
      await refreshAccounts(); // balances change

      // Loan-payment auto-split: when the new transaction is a plain (non-split)
      // transfer whose DESTINATION is a loan account, treat it as a loan payment
      // and open the split editor pre-seeded with the interest/escrow/principal
      // legs — mirroring the inline Category-cell picker. Import/paycheck paths
      // intentionally do NOT do this.
      const isPlainTransfer =
        !!created.fromAccountId &&
        !!created.toAccountId &&
        (!input.splits || input.splits.length < 2);
      const target = created.toAccountId
        ? accounts.find((a) => a.id === created.toAccountId)
        : undefined;
      if (isPlainTransfer && target?.type === "loan") {
        // Scope the split editor to the paying (from) account.
        const fromAccount = accounts.find((a) => a.id === created.fromAccountId);
        if (fromAccount) {
          const rows = await window.ledger.getLedger(fromAccount.id);
          const row = rows.find((r) => r.transaction?.id === created.id);
          if (row?.transaction) {
            await openSplitEditor(
              row.transaction,
              fromAccount,
              false,
              undefined,
              row.signedAmountCents,
              async () => {
                if (selectedId) await refreshLedger(selectedId);
                await refreshAccounts();
              },
              // Cancel backs out the just-created transfer with no undo footprint,
              // so canceling the split dialog behaves as if it was never created.
              async () => {
                try {
                  await window.ledger.cancelPendingTransaction(created.id);
                  await refreshAccounts();
                  if (selectedId) await refreshLedger(selectedId);
                  setHoldingsReloadKey((k) => k + 1);
                } catch (e) {
                  setToast(e instanceof Error ? e.message : "Could not remove the transaction.");
                }
              }
            );
          }
        }
      }
      // Installment/BNPL destination: a transfer INTO an installment account is a
      // plan payment, so open the Apply-payment dialog seeded with the just-created
      // transaction. This rewrites it as a plan-attributed split (principal +
      // interest), mirroring the flow used when an existing/imported transaction's
      // destination is changed to an installment account.
      if (isPlainTransfer && target?.type === "installment") {
        setPlanApplyExisting({
          account: target,
          tx: {
            id: created.id,
            amountCents: Math.abs(created.amountCents),
            date: created.date,
            fromAccountId: created.fromAccountId,
          },
          // Created just to seed the dialog: Cancel should back it out.
          deleteOnCancel: true,
        });
      }
    },
    [selectedId, refreshLedger, refreshAccounts, accounts, openSplitEditor]
  );

  // Apply a category/none/transfer change to a transaction. Always clears any
  // existing split legs (splits:[]) so a former split becomes a single entry.
  const applyCategoryChange = useCallback(
    async (id: string, choice: CategoryChoice) => {
      if (!selected) return;
      const row = ledger.find((r) => r.transaction?.id === id);
      const t = row?.transaction;
      if (!t) return;
      // Which side is the viewed account on? Keep that; change the other side.
      const accountIsFrom = t.fromAccountId === selected.id;
      if (choice.kind === "transfer") {
        const target = accounts.find((a) => a.id === choice.accountId);
        // Transfer INTO an installment/BNPL account: this is a plan payment. Open
        // the plan-apply dialog seeded with THIS transaction (its amount/from),
        // which rewrites it as a plan-attributed split (principal + interest).
        // Do this instead of committing a plain transfer.
        const outflowToInstallment =
          target?.type === "installment" && (accountIsFrom || row!.signedAmountCents < 0);
        if (outflowToInstallment && target) {
          setPlanApplyExisting({
            account: target,
            tx: {
              id: t.id,
              amountCents: Math.abs(t.amountCents),
              date: t.date,
              fromAccountId: accountIsFrom ? selected.id : t.fromAccountId,
            },
          });
          return;
        }
        // When a NON-SPLIT outflow is pointed at a LOAN account, treat it as a
        // loan payment: apply the transfer, then open the split editor pre-seeded
        // with the auto principal/interest split. Fires from any prior category
        // state (uncategorized or categorized) — only an existing split is exempt.
        const notSplit = !row!.isSplit;
        const outflow = accountIsFrom || row!.signedAmountCents < 0;
        const autoLoanSplit = target?.type === "loan" && notSplit && outflow;

        await window.ledger.updateTransaction({
          id,
          categoryId: null,
          fromAccountId: accountIsFrom ? selected.id : choice.accountId,
          toAccountId: accountIsFrom ? choice.accountId : selected.id,
          // Discard any split legs when switching to a plain transfer.
          splits: [],
        });
        await refreshLedger(selected.id);
        await refreshAccounts();

        if (autoLoanSplit) {
          // Re-fetch the updated transaction (now a transfer) and open the split
          // editor with the auto-computed principal/interest legs.
          const rows = await window.ledger.getLedger(selected.id);
          const updated = rows.find((r) => r.transaction?.id === id);
          if (updated?.transaction) {
            await openSplitEditor(
              updated.transaction,
              selected,
              false,
              undefined,
              updated.signedAmountCents,
              async () => {
                await refreshLedger(selected.id);
                await refreshAccounts();
              }
            );
          }
        }
        return;
      }
      // Category or none: clear the counterparty side so it's single-entry.
      await window.ledger.updateTransaction({
        id,
        categoryId: choice.kind === "category" ? choice.categoryId : null,
        fromAccountId: accountIsFrom ? selected.id : null,
        toAccountId: accountIsFrom ? null : selected.id,
        // Discard any split legs when switching to a plain category/none.
        splits: [],
      });
      await refreshLedger(selected.id);
      await refreshAccounts();
    },
    [selected, ledger, accounts, refreshLedger, refreshAccounts, openSplitEditor]
  );

  // The Category column can set a category, clear it, or convert the row into a
  // transfer (choosing another account). We preserve the viewed account's side of
  // the entry (determined by the current from/to) and set/clear the other side.
  const handleSetCategoryOrTransfer = useCallback(
    async (id: string, choice: CategoryChoice) => {
      if (!selected) return;
      const row = ledger.find((r) => r.transaction?.id === id);
      const t = row?.transaction;
      if (!t) return;
      // "Split…" opens the split editor, seeded from the transaction's current state.
      if (choice.kind === "split") {
        await openSplitEditor(
          t,
          selected,
          !!row!.isSplit,
          row!.splits,
          row!.signedAmountCents,
          async () => {
            await refreshLedger(selected.id);
            await refreshAccounts();
          }
        );
        return;
      }
      // Changing a SPLIT transaction to a plain category/transfer discards its
      // split legs. Confirm first; the actual change (and split removal) happens
      // in applyCategoryChange after the user clicks "Change".
      if (row!.isSplit) {
        setPendingSplitChange({ id, choice });
        return;
      }
      await applyCategoryChange(id, choice);
    },
    [selected, ledger, accounts, applyCategoryChange, openSplitEditor, refreshLedger, refreshAccounts]
  );

  // Persist split legs from the split editor.
  const saveSplit = useCallback(
    async (splits: NewSplitInput[]) => {
      if (!splitEditor) return;
      const owner = splitEditor.account;
      try {
        // A split is owned by a single account; its counterparties live in
        // transfer legs. Normalize the transaction's from/to to just the owning
        // side so the leg sum matches the stored owning-signed total (avoids
        // "splits don't sum" when converting a transfer into a split).
        const signedTotal = splitEditor.signedTotalCents;
        const owningFrom = signedTotal < 0 ? owner.id : null;
        const owningTo = signedTotal < 0 ? null : owner.id;
        await window.ledger.updateTransaction({
          id: splitEditor.txId,
          amountCents: Math.abs(signedTotal),
          fromAccountId: owningFrom,
          toAccountId: owningTo,
          splits,
        });
        const onSaved = splitEditor.onSaved;
        setSplitEditor(null);
        if (onSaved) await onSaved();
      } catch (e) {
        setToast(e instanceof Error ? e.message : "Could not save split.");
      }
    },
    [splitEditor]
  );

  // Save edits to an existing paycheck: rebuild the deposit split legs from the
  // edited paycheck input and replace them on the transaction. (Employer
  // contributions are separate transactions and aren't edited here.)
  const updatePaycheck = useCallback(
    async (input: PaycheckInput) => {
      if (!paycheckEditor) return;
      try {
        const { transactions, netCents } = buildPaycheckTransactions(input);
        const splits = transactions[0].splits ?? [];
        await window.ledger.updateTransaction({
          id: paycheckEditor.txId,
          amountCents: netCents,
          fromAccountId: null,
          toAccountId: input.depositAccountId,
          splits,
          payee: input.employer.trim() || null,
          date: input.date,
        });
        const onSaved = paycheckEditor.onSaved;
        setPaycheckEditor(null);
        if (onSaved) await onSaved();
      } catch (e) {
        setToast(e instanceof Error ? e.message : "Could not update paycheck.");
      }
    },
    [paycheckEditor]
  );

  // Stage a delete: the grid's trash button asks for confirmation first.
  const handleDelete = useCallback((id: string) => {
    setPendingDeleteId(id);
  }, []);

  // Build a recurring-rule seed from a transaction (used by "Add to Recurring").
  const seedFromTransaction = useCallback(
    (t: Transaction): Partial<NewRecurringRuleInput> => ({
      name: t.payee?.trim() || "Recurring",
      amountCents: t.amountCents,
      estimateMode: "fixed",
      fromAccountId: t.fromAccountId,
      toAccountId: t.toAccountId,
      categoryId: t.categoryId,
      frequency: "monthly",
      intervalCount: 1,
      startDate: t.date,
      // Anchor monthly rules to the transaction's day-of-month.
      dayOfMonth: Number(t.date.slice(8, 10)) || null,
    }),
    []
  );
  seedFromTransactionRef.current = seedFromTransaction;

  // Apply a category / uncategorized / transfer choice to MANY selected rows at
  // once (Bulk Category). Each row keeps the viewed account's side; the other
  // side is set/cleared. No loan auto-split in bulk. Split legs are discarded.
  const bulkSetCategory = useCallback(
    async (ids: string[], choice: CategoryChoice) => {
      if (!selected || ids.length === 0) return;
      if (choice.kind === "split") return; // not supported in bulk
      try {
        const updates = ids.flatMap((id) => {
          const t = ledger.find((r) => r.transaction?.id === id)?.transaction;
          if (!t) return [];
          const accountIsFrom = t.fromAccountId === selected.id;
          if (choice.kind === "transfer") {
            return [
              {
                id,
                categoryId: null,
                fromAccountId: accountIsFrom ? selected.id : choice.accountId,
                toAccountId: accountIsFrom ? choice.accountId : selected.id,
                splits: [],
              },
            ];
          }
          return [
            {
              id,
              categoryId: choice.kind === "category" ? choice.categoryId : null,
              fromAccountId: accountIsFrom ? selected.id : null,
              toAccountId: accountIsFrom ? null : selected.id,
              splits: [],
            },
          ];
        });
        await window.ledger.bulkUpdateTransactions(updates);
        await refreshLedger(selected.id);
        await refreshAccounts();
        setToast(`Updated ${ids.length} transaction(s).`);
      } catch (e) {
        setToast(e instanceof Error ? e.message : "Bulk category change failed.");
      }
    },
    [selected, ledger, refreshLedger, refreshAccounts]
  );

  // Build the "Bulk Category" submenu: Uncategorized, a disabled Split, then
  // categories, then transfer accounts — applied to the given selected ids.
  const buildBulkCategorySubmenu = useCallback(
    (ids: string[]): ContextMenuItem[] => {
      const catItems: ContextMenuItem[] = categoryOptions(categories).map((o) => ({
        label: o.display,
        onClick: () =>
          void bulkSetCategory(ids, {
            kind: "category",
            categoryId: o.category.id,
            label: o.display,
          }),
      }));
      const acctItems: ContextMenuItem[] = accounts
        .filter((a) => a.id !== selected?.id)
        .map((a) => {
          // Installment/BNPL accounts need a per-transaction principal/interest
          // allocation (Apply-payment), which can't be applied in bulk.
          const isInstallment = a.type === "installment";
          return {
            label: isInstallment ? `→ ${a.name} (use Apply payment)` : `→ ${a.name}`,
            disabled: isInstallment,
            onClick: isInstallment
              ? undefined
              : () => void bulkSetCategory(ids, { kind: "transfer", accountId: a.id, label: a.name }),
          };
        });
      return [
        { label: "— Uncategorized —", onClick: () => void bulkSetCategory(ids, { kind: "none" }) },
        { label: "Split… (not available in bulk)", disabled: true },
        ...catItems,
        ...acctItems,
      ];
    },
    [categories, accounts, selected, bulkSetCategory]
  );

  // Right-click on a ledger cell: offer Copy <field> and Add to Recurring.
  // Move a transaction to another account: replace the CURRENT (owning) account
  // on whichever side it occupies (from/to) with the target account, leaving the
  // amount, sign, category/splits, and counterparty untouched. The row leaves
  // this ledger and appears in the target account's ledger.
  const moveTransaction = useCallback(
    async (txId: string, targetAccountId: string) => {
      if (!selected) return;
      const t = ledger.find((r) => r.transaction?.id === txId)?.transaction;
      if (!t) return;
      const patch: { id: string; fromAccountId?: string | null; toAccountId?: string | null } = { id: txId };
      if (t.fromAccountId === selected.id) patch.fromAccountId = targetAccountId;
      else if (t.toAccountId === selected.id) patch.toAccountId = targetAccountId;
      else return; // current account isn't the owning side; nothing to move
      try {
        await window.ledger.updateTransaction(patch);
        await refreshLedger(selected.id);
        await refreshAccounts();
        const name = accounts.find((a) => a.id === targetAccountId)?.name ?? "account";
        setToast(`Moved transaction to ${name}.`);
      } catch (e) {
        setToast(e instanceof Error ? e.message : "Could not move the transaction.");
      }
    },
    [selected, ledger, accounts, refreshLedger, refreshAccounts]
  );

  const handleCellContext = useCallback(
    (info: {
      x: number;
      y: number;
      field: string;
      headerName: string;
      displayValue: string;
      transactionId: string;
      isOpening: boolean;
      selectedTransactionIds: string[];
    }) => {
      const items: ContextMenuItem[] = [];
      if (info.displayValue) {
        items.push({
          label: `Copy ${info.headerName || "field"}`,
          onClick: () => {
            void navigator.clipboard.writeText(info.displayValue);
            setToast(`Copied ${info.headerName || "field"}.`);
          },
        });
      }
      // "Add to Recurring" applies to real transactions only (not the opening row).
      if (!info.isOpening) {
        const row = ledger.find((r) => r.transaction?.id === info.transactionId);
        const t = row?.transaction;
        if (t) {
          items.push({
            label: "Add to Recurring…",
            onClick: () => {
              setRecurringSeed(seedFromTransaction(t));
              setShowRecurring(true);
            },
          });
          // "Adjust plan…" — installment/BNPL accounts only. Opens the adjustment
          // dialog in picker mode so the user chooses which plan to credit/charge
          // (signed principal) or add a late fee to.
          if (selected?.type === "installment") {
            items.push({
              label: "Adjust plan…",
              onClick: () => setAdjustPlanFor(selected),
            });
          }
          // "Move to account…" — reassign the transaction to another account.
          // Only when the current account is the owning side, it isn't an
          // investment-trade row (moving would desync the holding), and there's
          // somewhere to move it. Exclude the current account and the transfer
          // counterparty (to avoid a from==to self-transfer).
          const isOwner = t.fromAccountId === selected?.id || t.toAccountId === selected?.id;
          const counterpartyId = t.fromAccountId === selected?.id ? t.toAccountId : t.fromAccountId;
          if (isOwner && !row?.trade) {
            const targets = accounts.filter((a) => a.id !== selected?.id && a.id !== counterpartyId);
            if (targets.length > 0) {
              items.push({
                label: "Move to account…",
                submenu: targets.map((a) => ({
                  label: a.name,
                  onClick: () => void moveTransaction(t.id, a.id),
                })),
              });
            }
          }
          // "Un-reconcile" — clear THIS account's reconcile bit. Shown when the
          // clicked row (or any selected row) is reconciled for this account.
          if (selected) {
            const sel = info.selectedTransactionIds.length > 1 ? info.selectedTransactionIds : [t.id];
            const reconciledIds = sel.filter((id) => {
              const rr = ledger.find((r) => r.transaction?.id === id);
              return rr?.transaction ? isReconciledForAccount(rr.transaction, selected.id, rr.splits) : false;
            });
            if (reconciledIds.length > 0) {
              items.push({
                label: reconciledIds.length > 1 ? `Un-reconcile (${reconciledIds.length})` : "Un-reconcile",
                onClick: () => setPendingUnreconcile(reconciledIds),
              });
            }
          }
        }
      }
      // Bulk actions when more than one transaction row is selected.
      if (info.selectedTransactionIds.length > 1) {
        const ids = info.selectedTransactionIds;
        items.push({
          label: `Bulk Category (${ids.length})`,
          submenu: buildBulkCategorySubmenu(ids),
        });
        items.push({
          label: `Bulk Delete (${ids.length})`,
          onClick: () => setPendingBulkDelete(ids),
        });
      }
      if (items.length === 0) return;
      setLedgerMenu({ x: info.x, y: info.y, items });
    },
    [ledger, seedFromTransaction, buildBulkCategorySubmenu, moveTransaction, accounts, selected]
  );

  // Un-reconcile the staged transactions (clear this account's side bit).
  const confirmUnreconcile = useCallback(async () => {
    if (!selected || !pendingUnreconcile || pendingUnreconcile.length === 0) return;
    const ids = pendingUnreconcile;
    setPendingUnreconcile(null);
    try {
      await window.ledger.setTransactionsReconciled(ids, selected.id, false);
      await refreshLedger(selected.id);
      await refreshAccounts();
      setToast(`Un-reconciled ${ids.length} transaction${ids.length === 1 ? "" : "s"}.`);
    } catch (e) {
      setToast(e instanceof Error ? e.message : "Could not un-reconcile.");
    }
  }, [selected, pendingUnreconcile, refreshLedger, refreshAccounts]);

  const confirmDelete = useCallback(async () => {
    if (!selected || !pendingDeleteId) return;
    const id = pendingDeleteId;
    setPendingDeleteId(null);
    try {
      await window.ledger.deleteTransaction(id);
      await refreshLedger(selected.id);
      await refreshAccounts();
      setHoldingsReloadKey((k) => k + 1); // trade legs may have been removed
    } catch (e) {
      setToast(e instanceof Error ? e.message : "Could not delete the transaction.");
    }
  }, [selected, pendingDeleteId, refreshLedger, refreshAccounts]);

  // Delete all transactions staged for bulk deletion, then refresh.
  const confirmBulkDelete = useCallback(async () => {
    if (!selected || !pendingBulkDelete || pendingBulkDelete.length === 0) return;
    const ids = pendingBulkDelete;
    setPendingBulkDelete(null);
    try {
      await window.ledger.bulkDeleteTransactions(ids);
      await refreshLedger(selected.id);
      await refreshAccounts();
      setHoldingsReloadKey((k) => k + 1);
      setToast(`Deleted ${ids.length} transaction(s).`);
    } catch (e) {
      setToast(e instanceof Error ? e.message : "Could not delete the transactions.");
    }
  }, [selected, pendingBulkDelete, refreshLedger, refreshAccounts]);

  // Human-readable description of the transaction pending deletion.
  const pendingDeleteLabel = useMemo(() => {
    if (!pendingDeleteId || !selected) return "";
    const row = ledger.find((r) => r.transaction?.id === pendingDeleteId);
    if (!row || !row.transaction) return "this transaction";
    const payee = row.transaction.payee?.trim();
    const amount = formatCents(
      Math.abs(row.signedAmountCents),
      selected.currency
    );
    return payee ? `“${payee}” (${amount})` : `this transaction (${amount})`;
  }, [pendingDeleteId, ledger, selected]);

  return (
    <div
      className="app"
      style={{ gridTemplateColumns: `${sidebarWidth}px 6px 1fr` }}
    >
      <aside className="sidebar">
        <h1>BudgetLion</h1>
        {accounts.map((a) => {
          // Investment/asset accounts display their net worth (cash + holdings);
          // other accounts display their cash balance.
          const valued = a.type === "investment" || a.type === "asset";
          const bal = valued ? worthMap.get(a.id) : balanceMap.get(a.id);
          return (
            <div
              key={a.id}
              className={"account-item" + (a.id === selectedId ? " active" : "")}
              onClick={() => setSelectedId(a.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                setSelectedId(a.id);
                const { clientX, clientY } = e;
                void window.ledger.accountIsEmpty(a.id).then((empty) =>
                  setAccountMenu({ x: clientX, y: clientY, account: a, canDelete: empty })
                );
              }}
            >
              {(() => {
                const url = (a.websiteUrl ?? "").trim();
                if (!url) {
                  // No URL: show a grayed-out, non-interactive icon.
                  return (
                    <span
                      className="account-web disabled"
                      aria-hidden="true"
                      title="No website URL set"
                    >
                      <GlobeIcon />
                    </span>
                  );
                }
                const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
                return (
                  <button
                    type="button"
                    className="account-web"
                    title={`Open ${href}`}
                    aria-label={`Open website for ${a.name}`}
                    onClick={(e) => {
                      // Don't let the click also select the account row.
                      e.stopPropagation();
                      void window.ledger.openExternal(href);
                    }}
                  >
                    <GlobeIcon />
                  </button>
                );
              })()}
              <div className="account-main">
                <div className="account-name">{a.name}</div>
                {a.accountCode && (
                  <div className="account-number">{a.accountCode}</div>
                )}
              </div>
              <div className="account-side">
                {bal != null && (
                  <div className="bal">{formatCents(bal * displaySign(a.type), a.currency)}</div>
                )}
                <div className="account-type">{a.type.replace("_", " ")}</div>
              </div>
            </div>
          );
        })}
        <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <button className="secondary" onClick={() => setShowAccountDialog(true)}>
            + Add Account
          </button>
          <button className="secondary" onClick={() => setShowCategoriesDialog(true)}>
            Categories…
          </button>
          <button className="secondary" onClick={() => setShowSearchDialog(true)}>
            Search…
          </button>
        </div>
      </aside>

      <div
        className="app-divider"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize accounts panel"
        title="Drag to resize the accounts panel"
        onMouseDown={startSidebarDrag}
      />

      <main className="main">
        {selected ? (
          <>
            <div className="toolbar">
              <h2>{selected.name}</h2>
              <label className="ledger-date-filter" title="Show transactions on or after this date">
                <span>From</span>
                <input
                  type="date"
                  value={ledgerFrom}
                  onChange={(e) => setLedgerFrom(e.target.value)}
                />
              </label>
              <label className="ledger-date-filter" title="Show transactions on or before this date">
                <span>To</span>
                <input
                  type="date"
                  value={ledgerTo}
                  onChange={(e) => setLedgerTo(e.target.value)}
                />
              </label>
              <button
                className="secondary icon-btn"
                onClick={() => setShowSearchDialog(true)}
                title="Search"
                aria-label="Search"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="7" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </button>
              <button
                className={"secondary icon-btn" + (showCharts ? " active-toggle" : "")}
                onClick={() => setShowCharts((v) => !v)}
                title="Charts"
                aria-label="Charts"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ display: "block" }}
                >
                  <path d="M21.21 15.89A10 10 0 1 1 8 2.83" />
                  <path d="M22 12A10 10 0 0 0 12 2v10z" />
                </svg>
              </button>
              <button
                className={"secondary icon-btn" + (showProjection ? " active-toggle" : "")}
                onClick={() => setShowProjection((v) => !v)}
                title="Forecast"
                aria-label="Forecast"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ display: "block" }}
                >
                  <line x1="3" y1="21" x2="21" y2="21" />
                  <line x1="3" y1="21" x2="3" y2="3" />
                  <polyline points="5 15 10 10 14 13 20 6" />
                  <polyline points="20 10 20 6 16 6" />
                </svg>
              </button>
              <button
                className="secondary icon-btn"
                title="Category Report…"
                aria-label="Category Report"
                onClick={() => setShowCategoryReport(true)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ display: "block" }}
                >
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <line x1="8" y1="13" x2="16" y2="13" />
                  <line x1="8" y1="17" x2="16" y2="17" />
                  <line x1="8" y1="9" x2="10" y2="9" />
                </svg>
              </button>
              <button
                className="secondary icon-btn"
                title="Net Worth Report…"
                aria-label="Net Worth Report"
                onClick={() => setShowNetWorth(true)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ display: "block" }}
                >
                  <ellipse cx="12" cy="5" rx="7" ry="2.5" />
                  <path d="M5 5v4c0 1.38 3.13 2.5 7 2.5s7-1.12 7-2.5V5" />
                  <path d="M5 9v4c0 1.38 3.13 2.5 7 2.5s7-1.12 7-2.5V9" />
                  <path d="M5 13v4c0 1.38 3.13 2.5 7 2.5s7-1.12 7-2.5v-4" />
                </svg>
              </button>
              <button className="secondary icon-btn" onClick={doPrint} title="Print…" aria-label="Print">
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ display: "block" }}
                >
                  <polyline points="6 9 6 2 18 2 18 9" />
                  <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                  <rect x="6" y="14" width="12" height="8" />
                </svg>
              </button>
              <button
                className="secondary icon-btn"
                title="Import transactions…"
                aria-label="Import transactions"
                onClick={() => startImport(selected)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ display: "block" }}
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              </button>
              <button
                className="secondary icon-btn"
                title="Export transactions…"
                aria-label="Export transactions"
                onClick={() => setShowExportDialog(true)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ display: "block" }}
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 8 12 3 17 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
              </button>
              {selected.type === "asset" ? (
                <button title="Record an asset (buy / sell / lost)" onClick={() => void openAssetRecord()}>
                  +/- New Asset
                </button>
              ) : (
                <>
                  <button
                    className="icon-btn"
                    title={
                      selected.type === "installment"
                        ? "Not available for installment/BNPL accounts — use Apply payment or Adjust plan"
                        : "Add a new transaction"
                    }
                    aria-label="New transaction"
                    disabled={selected.type === "installment"}
                    onClick={() => {
                      setInvTxMode("choose");
                      setShowTxDialog(true);
                    }}
                  >
                    <svg
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      style={{ display: "block" }}
                    >
                      <circle cx="12" cy="12" r="10" />
                      <line x1="12" y1="8" x2="12" y2="16" />
                      <line x1="8" y1="12" x2="16" y2="12" />
                    </svg>
                  </button>
                  <button
                    className="secondary icon-btn"
                    title={
                      selected.type === "installment"
                        ? "Not available for installment/BNPL accounts"
                        : "Enter a paycheck"
                    }
                    aria-label="New paycheck"
                    disabled={selected.type === "installment"}
                    onClick={() => setShowPaycheckDialog(true)}
                  >
                    <svg
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      style={{ display: "block" }}
                    >
                      <circle cx="12" cy="12" r="10" />
                      <line x1="12" y1="6" x2="12" y2="18" />
                      <path d="M15 9a3 3 0 0 0-3-2h-1a2.5 2.5 0 0 0 0 5h2a2.5 2.5 0 0 1 0 5h-1a3 3 0 0 1-3-2" />
                    </svg>
                  </button>
                </>
              )}
              <button
                className="secondary icon-btn"
                style={{ marginLeft: "auto" }}
                title="Reconcile transactions…"
                aria-label="Reconcile"
                onClick={() => setShowReconcile(true)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ display: "block" }}
                >
                  <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                  <polyline points="22 4 12 14.01 9 11.01" />
                </svg>
              </button>
            </div>
            {selected.type === "investment" && (
              <HoldingsPanel account={selected} reloadKey={holdingsReloadKey} dark={dark} />
            )}
            {selected.type === "asset" && (
              <AssetHoldingsPanel account={selected} reloadKey={holdingsReloadKey} dark={dark} />
            )}
            {selected.type === "installment" && (
              <PlansPanel
                account={selected}
                categories={categories}
                reloadKey={holdingsReloadKey}
                onApplyPayment={() => setPlanPaymentFor(selected)}
                onChanged={() => {
                  setHoldingsReloadKey((k) => k + 1);
                  // Recording a purchase (or other plan change) posts/removes
                  // transactions owned by this installment account, so refresh
                  // the ledger grid and sidebar balances too.
                  if (selectedId) void refreshLedger(selectedId);
                  void refreshAccounts();
                }}
                onSplitPurchase={async (txId) => {
                  // The purchase was just recorded (uncategorized). Open the split
                  // editor on it so the user can divide it across categories.
                  const rows = await window.ledger.getLedger(selected.id);
                  const row = rows.find((r) => r.transaction?.id === txId);
                  if (row?.transaction) {
                    await openSplitEditor(
                      row.transaction,
                      selected,
                      !!row.isSplit,
                      row.splits,
                      row.signedAmountCents,
                      async () => {
                        await refreshLedger(selected.id);
                        await refreshAccounts();
                        setHoldingsReloadKey((k) => k + 1);
                      }
                    );
                  }
                }}
              />
            )}
            {showCharts && (
              <ChartsPanel
                account={selected}
                dark={dark}
                onClose={() => setShowCharts(false)}
                onToast={setToast}
                onOpenSearch={(criteria) => {
                  setShowCharts(false);
                  void runSearch(criteria);
                }}
              />
            )}
            {showProjection && (
              <ProjectionPanel
                account={selected}
                dark={dark}
                onClose={() => setShowProjection(false)}
                initialColumnWidths={forecastColumnWidths}
                onColumnWidthsChange={handleForecastColumnWidthsChange}
              />
            )}
            {selected.type === "asset" ? null : (!ledgerInfinite && filteredLedger.length === 0) ? (
              <div className="empty">
                {ledger.length === 0
                  ? "No transactions yet. Add one to get started."
                  : "No transactions in the selected date range."}
              </div>
            ) : (
              <LedgerGrid
                account={selected}
                rows={filteredLedger}
                categories={categories}
                accounts={accounts}
                dark={dark}
                onEdit={handleEdit}
                onEditOpening={handleEditOpening}
                onSetCategoryOrTransfer={handleSetCategoryOrTransfer}
                onDelete={handleDelete}
                onCellContext={handleCellContext}
                columnWidths={columnWidths}
                onColumnWidthsChange={handleColumnWidthsChange}
                payeeSuggestions={payeeSuggestions}
                memoSuggestions={memoSuggestions}
                onSelectionChange={setSelectedTxIds}
                rowCount={ledgerInfinite ? ledgerCount ?? undefined : undefined}
                getPage={
                  ledgerInfinite
                    ? (offset, limit, sort) =>
                        window.ledger.getLedgerPage(
                          selected.id, offset, limit, sort,
                          ledgerFrom || null, ledgerTo || null
                        )
                    : undefined
                }
                bumpKey={ledgerBumpKey}
                accountHasReconciledOverride={ledgerInfinite ? ledgerHasReconciled : undefined}
                sort={ledgerSort}
                onSortChange={setLedgerSort}
              />
            )}
          </>
        ) : (
          <div className="empty">Create an account to begin.</div>
        )}
      </main>

      {showAccountDialog && (
        <NewAccountDialog
          categories={categories}
          accounts={accounts}
          onCancel={() => setShowAccountDialog(false)}
          onCreate={createAccount}
        />
      )}
      {showTxDialog && selected && selected.type === "investment" && invTxMode === "choose" && (
        <div className="dialog-backdrop" onClick={() => setShowTxDialog(false)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h3>New Transaction</h3>
            <p className="muted">What would you like to record in {selected.name}?</p>
            <div className="dialog-actions" style={{ justifyContent: "flex-start", gap: 10 }}>
              <button onClick={() => setInvTxMode("trade")}>Trade (buy / sell / dividend / grant)</button>
              <button className="secondary" onClick={() => setInvTxMode("cash")}>
                Transfer / cash transaction
              </button>
            </div>
            <div className="dialog-actions">
              <button className="secondary" onClick={() => setShowTxDialog(false)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
      {showTxDialog && selected && selected.type === "investment" && invTxMode === "trade" && (
        <NewInvestmentDialog
          account={selected}
          categories={categories}
          onCancel={() => setShowTxDialog(false)}
          onSubmit={recordTrade}
        />
      )}
      {showTxDialog &&
        selected &&
        (selected.type !== "investment" || invTxMode === "cash") && (
          <NewTransactionDialog
            account={selected}
            accounts={accounts}
            categories={categories}
            payeeSuggestions={payeeSuggestions}
            memoSuggestions={memoSuggestions}
            onCancel={() => setShowTxDialog(false)}
            onCreate={createTransaction}
          />
        )}
      {showPaycheckDialog && (
        <PaycheckDialog
          accounts={accounts}
          categories={categories}
          defaultDepositAccountId={selected?.id ?? null}
          onCancel={() => setShowPaycheckDialog(false)}
          onSubmit={createPaycheck}
        />
      )}
      {showAssetRecord && selected && (
        <AssetRecordDialog
          account={selected}
          heldItems={heldAssets}
          onCancel={() => setShowAssetRecord(false)}
          onSubmit={createAssetRecord}
        />
      )}
      {showNetWorth && <NetWorthReport onClose={() => setShowNetWorth(false)} />}
      {showCategoryReport && (
        <CategoryReport
          initialAccountId={selected?.id ?? null}
          onClose={() => setShowCategoryReport(false)}
        />
      )}
      {showReconcile && selected && (
        <ReconcileDialog
          account={selected}
          accounts={accounts}
          rows={ledger}
          categories={categories}
          onCancel={() => setShowReconcile(false)}
          onReconcile={createReconcile}
        />
      )}
      {errorMessage && (
        <div className="dialog-backdrop" onClick={() => setErrorMessage(null)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h3>Notice</h3>
            <p style={{ margin: 0 }}>{errorMessage}</p>
            <div className="dialog-actions">
              <button onClick={() => setErrorMessage(null)} autoFocus>
                OK
              </button>
            </div>
          </div>
        </div>
      )}
      {showCategoriesDialog && (
        <CategoriesDialog
          categories={categories}
          usedCategoryIds={new Set(Object.keys(categoryUsage))}
          onClose={() => setShowCategoriesDialog(false)}
          onAdd={addCategory}
          onUpdate={updateCategoryFields}
          onDelete={deleteCategory}
        />
      )}
      {pendingDeleteId && (
        <ConfirmDialog
          title="Delete transaction?"
          message={`Are you sure you want to delete ${pendingDeleteLabel}? This can’t be undone.`}
          confirmLabel="Delete"
          onConfirm={confirmDelete}
          onCancel={() => setPendingDeleteId(null)}
        />
      )}
      {pendingBulkDelete && pendingBulkDelete.length > 0 && (
        <ConfirmDialog
          title="Delete transactions?"
          message={`Are you sure you want to delete ${pendingBulkDelete.length} selected transaction(s)? This can’t be undone.`}
          confirmLabel="Delete"
          onConfirm={() => void confirmBulkDelete()}
          onCancel={() => setPendingBulkDelete(null)}
        />
      )}
      {showImportDialog && selected && (
        <ImportDialog
          account={selected}
          accounts={accounts}
          onCancel={() => setShowImportDialog(false)}
          onDone={async (count) => {
            setShowImportDialog(false);
            if (selected) await refreshLedger(selected.id);
            await refreshAccounts();
            setToast(
              count === 0
                ? "No new transactions imported (all were duplicates)."
                : `Imported ${count} transaction(s) into ${selected.name}.`
            );
          }}
        />
      )}
      {showImportChooser && selected && selected.type === "investment" && (
        <div className="dialog-backdrop" onClick={() => setShowImportChooser(false)}>
          <div className="dialog" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
            <h3>Import into {selected.name}</h3>
            <p style={{ fontSize: 13, color: "var(--muted)", marginTop: 0 }}>
              This is an investment account. What would you like to import?
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8 }}>
              <button
                onClick={() => {
                  setShowImportChooser(false);
                  setShowImportDialog(true);
                }}
              >
                Cash transactions
                <span style={{ display: "block", fontSize: 12, opacity: 0.8, fontWeight: "normal" }}>
                  CSV, Excel, OFX/QFX/QBO, QIF, or a statement PDF (e.g. HSA spending)
                </span>
              </button>
              <button
                onClick={() => {
                  setShowImportChooser(false);
                  setShowInvestmentImport(true);
                }}
              >
                Investment transactions
                <span style={{ display: "block", fontSize: 12, opacity: 0.8, fontWeight: "normal" }}>
                  Trade/history CSV (buys, sells, dividends)
                </span>
              </button>
            </div>
            <div className="dialog-actions">
              <button className="secondary" onClick={() => setShowImportChooser(false)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
      {showInvestmentImport && selected && selected.type === "investment" && (
        <InvestmentImportDialog
          account={selected}
          onCancel={() => setShowInvestmentImport(false)}
          onDone={async (count) => {
            setShowInvestmentImport(false);
            if (selected) await refreshLedger(selected.id);
            await refreshAccounts();
            setHoldingsReloadKey((k) => k + 1);
            setToast(
              count === 0
                ? "No trades imported."
                : `Imported ${count} trade(s) into ${selected.name}.`
            );
          }}
        />
      )}
      {planApplyExisting && (
        <PlanPaymentDialog
          account={planApplyExisting.account}
          accounts={accounts}
          categories={categories}
          existingTx={planApplyExisting.tx}
          onCancel={async () => {
            const state = planApplyExisting;
            setPlanApplyExisting(null);
            // New-transaction flow: the transfer was created only to seed this
            // dialog, so backing out (Cancel) should delete it so nothing is left
            // behind. The imported/existing path leaves the transaction untouched.
            if (state?.deleteOnCancel) {
              try {
                // Back out the pending transaction with no undo footprint (its
                // create entry is discarded and the delete isn't journaled), so
                // Cancel behaves as if the transaction was never created.
                await window.ledger.cancelPendingTransaction(state.tx.id);
                await refreshAccounts();
                if (selectedId) await refreshLedger(selectedId);
                setHoldingsReloadKey((k) => k + 1);
              } catch (e) {
                setToast(e instanceof Error ? e.message : "Could not remove the transaction.");
              }
            }
          }}
          onSubmit={() => setPlanApplyExisting(null)}
          onApplyToExisting={async (txId, splits) => {
            const fromId = planApplyExisting.tx.fromAccountId;
            setPlanApplyExisting(null);
            try {
              // The split is OWNED by the funding (from) account; the installment
              // account is reached via the transfer legs (each tagged plan_id).
              // toAccountId stays null so the owning side is unambiguous and the
              // legs (negative outflow) sum to the owning signed total.
              await window.ledger.updateTransaction({
                id: txId,
                fromAccountId: fromId,
                toAccountId: null,
                categoryId: null,
                splits,
              });
              await refreshAccounts();
              if (selectedId) await refreshLedger(selectedId);
              setHoldingsReloadKey((k) => k + 1);
              // If this was initiated from the Search results view, re-snapshot
              // its data so the rewritten split shows there too.
              if (searchData) await reloadSearch();
              setToast("Applied to plan(s).");
            } catch (e) {
              setToast(e instanceof Error ? e.message : "Could not apply to plans.");
            }
          }}
        />
      )}
      {planPaymentFor && (
        <PlanPaymentDialog
          account={planPaymentFor}
          accounts={accounts}
          categories={categories}
          onCancel={() => setPlanPaymentFor(null)}
          onSubmit={async (input) => {
            setPlanPaymentFor(null);
            try {
              await window.ledger.createTransaction(input);
              await refreshAccounts();
              if (selectedId) await refreshLedger(selectedId);
              setHoldingsReloadKey((k) => k + 1);
              setToast("Payment applied across plans.");
            } catch (e) {
              setToast(e instanceof Error ? e.message : "Could not apply the payment.");
            }
          }}
        />
      )}
      {adjustPlanFor && (
        <AdjustPlanDialog
          accountId={adjustPlanFor.id}
          currency={adjustPlanFor.currency}
          categories={categories}
          onCancel={() => setAdjustPlanFor(null)}
          onSubmit={async (input) => {
            setAdjustPlanFor(null);
            try {
              await window.ledger.adjustPlan(input);
              await refreshAccounts();
              if (selectedId) await refreshLedger(selectedId);
              setHoldingsReloadKey((k) => k + 1);
              setToast("Plan adjusted.");
            } catch (e) {
              setToast(e instanceof Error ? e.message : "Could not adjust the plan.");
            }
          }}
        />
      )}
      {showExportDialog && selected && (
        <ExportDialog
          account={selected}
          rows={ledger}
          categories={categories}
          accounts={accounts}
          printFont={{ font: printFontRef.current.font, sizePx: printFontRef.current.size }}
          onCancel={() => setShowExportDialog(false)}
          onDone={(message) => {
            setShowExportDialog(false);
            setToast(message);
          }}
        />
      )}
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}

      {accountMenu && (
        <ContextMenu
          x={accountMenu.x}
          y={accountMenu.y}
          items={[
            { label: "View", onClick: () => setViewAccount(accountMenu.account) },
            { label: "Edit", onClick: () => setEditAccount(accountMenu.account) },
            ...(accountMenu.canDelete
              ? [{ label: "Delete", onClick: () => setPendingAccountDelete(accountMenu.account) }]
              : []),
          ]}
          onClose={() => setAccountMenu(null)}
        />
      )}
      {pendingAccountDelete && (
        <ConfirmDialog
          title="Delete account?"
          message={`Delete the empty account “${pendingAccountDelete.name}”? This can’t be undone.`}
          confirmLabel="Delete"
          onConfirm={deleteAccountConfirmed}
          onCancel={() => setPendingAccountDelete(null)}
        />
      )}
      {pendingUnreconcile && pendingUnreconcile.length > 0 && (
        <ConfirmDialog
          title="Un-reconcile?"
          message={
            `This will clear the reconciled flag for ${pendingUnreconcile.length} transaction` +
            `${pendingUnreconcile.length === 1 ? "" : "s"} on “${selected?.name}”. ` +
            `They'll become editable and deletable again. Continue?`
          }
          confirmLabel="Un-reconcile"
          destructive={false}
          onConfirm={confirmUnreconcile}
          onCancel={() => setPendingUnreconcile(null)}
        />
      )}
      {viewAccount && (
        <ViewAccountDialog account={viewAccount} onClose={() => setViewAccount(null)} />
      )}
      {editAccount && (
        <EditAccountDialog
          account={editAccount}
          categories={categories}
          accounts={accounts}
          onCancel={() => setEditAccount(null)}
          onSave={saveAccount}
        />
      )}
      {splitEditor && (
        <SplitEditorDialog
          account={splitEditor.account}
          accounts={accounts}
          categories={categories}
          signedTotalCents={splitEditor.signedTotalCents}
          initialSplits={splitEditor.initialSplits}
          readOnly={splitEditor.readOnly}
          currentAccountId={splitEditor.account.id}
          fromAccountName={splitEditor.fromAccountName}
          onCancel={async () => {
            const cancel = splitEditor.onCancel;
            setSplitEditor(null);
            if (cancel) await cancel();
          }}
          onSave={saveSplit}
        />
      )}
      {paycheckEditor && (
        <PaycheckDialog
          accounts={accounts}
          categories={categories}
          initialInput={paycheckEditor.initialInput}
          mode="edit"
          readOnly={paycheckEditor.readOnly}
          onCancel={() => setPaycheckEditor(null)}
          onSubmit={updatePaycheck}
        />
      )}
      {pendingSplitChange && (
        <ConfirmDialog
          title="Change category?"
          message="This transaction is split. Changing it to a single category or transfer will delete its split legs. Continue?"
          confirmLabel="Change"
          cancelLabel="Cancel"
          onConfirm={() => {
            const pending = pendingSplitChange;
            setPendingSplitChange(null);
            void applyCategoryChange(pending.id, pending.choice);
          }}
          onCancel={() => setPendingSplitChange(null)}
        />
      )}
      {showRecurring && (
        <RecurringRulesDialog
          accounts={accounts}
          categories={categories}
          initialSeed={recurringSeed}
          onClose={() => {
            setShowRecurring(false);
            setRecurringSeed(null);
          }}
          onChanged={() => setToast("Recurring rules updated.")}
        />
      )}
      {ledgerMenu && (
        <ContextMenu
          x={ledgerMenu.x}
          y={ledgerMenu.y}
          items={ledgerMenu.items}
          onClose={() => setLedgerMenu(null)}
        />
      )}
      {dedupeScanning && <Toast message="Scanning for duplicates…" onDone={() => {}} />}
      {dedupeAskAI && (
        <ConfirmDialog
          title="Use AI for de-duplication?"
          message="An AI provider is configured and responding. Use it to judge whether payee names refer to the same payee? Choosing “No” uses basic exact-match comparison."
          confirmLabel="Yes, use AI"
          cancelLabel="No, basic match"
          destructive={false}
          onConfirm={() => {
            setDedupeAskAI(false);
            void startDedupeScan(true);
          }}
          onCancel={() => {
            setDedupeAskAI(false);
            void startDedupeScan(false);
          }}
        />
      )}
      {dedupePairs.length > 0 &&
        dedupeIndex < dedupePairs.length &&
        (() => {
          const pair = dedupePairs[dedupeIndex];
          return (
            <DedupeDialog
              a={pair.a}
              b={pair.b}
              currency={selected?.currency ?? "USD"}
              accounts={accounts}
              categories={categories}
              splitsByTx={dedupeSplits}
              accountId={dedupeAccountId}
              progressLabel={`${dedupeIndex + 1} of ${dedupePairs.length}`}
              onDelete={(id) => void handleDedupeDelete(id)}
              onSkip={handleDedupeSkip}
              onClose={closeDedupe}
            />
          );
        })()}
      {showSearchDialog && (
        <SearchDialog
          accounts={accounts}
          categories={categories}
          initialAccountId={selectedId}
          onCancel={() => setShowSearchDialog(false)}
          onSearch={(criteria) => void runSearch(criteria)}
        />
      )}
      {searchData && searchCriteria && (
        <SearchResults
          data={searchData}
          criteria={searchCriteria}
          dark={dark}
          onClose={() => {
            setSearchData(null);
            setSearchCriteria(null);
          }}
          onReload={() => void reloadSearch()}
          onToast={setToast}
          onEditSplit={(tx, account, isSplit, splits, signedTotalCents) =>
            void openSplitEditor(tx, account, isSplit, splits, signedTotalCents, () =>
              reloadSearch()
            )
          }
          onApplyToInstallment={(installment, tx) =>
            setPlanApplyExisting({ account: installment, tx })
          }
        />
      )}
    </div>
  );
}

/** Small auto-dismissing status message. */
function Toast({ message, onDone }: { message: string; onDone: () => void }) {
  useEffect(() => {
    const t = setTimeout(onDone, 4000);
    return () => clearTimeout(t);
  }, [onDone]);
  return <div className="toast">{message}</div>;
}
