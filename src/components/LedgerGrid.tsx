import { useCallback, useEffect, useMemo, useRef } from "react";
import { AgGridReact } from "ag-grid-react";
import {
  AllCommunityModule,
  ModuleRegistry,
  type CellContextMenuEvent,
  type CellDoubleClickedEvent,
  type CellValueChangedEvent,
  type ColDef,
  type ColumnResizedEvent,
  type GridReadyEvent,
  type PostSortRowsParams,
  type SortChangedEvent,
  type ValueFormatterParams,
  type ValueParserParams,
} from "ag-grid-community";
import type { Account, Category, LedgerRow } from "../shared/types";
import { isReconciledForAccount, isReconciledEitherSide } from "../core/reconcile";
import { displaySign, formatCents, parseCents } from "../core/money";
import { categoryDisplayName } from "../core/categories";
import { CategoryAccountEditor, type CategoryChoice } from "./CategoryAccountEditor";
import { TrashIcon } from "./TrashIcon";
import { AutocompleteCellEditor } from "./AutocompleteCellEditor";

// Register all community modules. v33 is tree-shakeable, so this pulls in the
// client-side row model, cell editors (text/date/select), and cell styling that
// the column definitions below rely on. Registering only the row-model module
// caused AG Grid error #200 for the editor/style features.
ModuleRegistry.registerModules([AllCommunityModule]);

interface Props {
  account: Account;
  rows: LedgerRow[];
  categories: Category[];
  accounts: Account[];
  dark: boolean;
  onEdit: (
    id: string,
    field: "date" | "payee" | "memo" | "amountCents" | "categoryId",
    value: unknown
  ) => void;
  // Edits to the synthetic opening-balance row update the account, not a transaction.
  onEditOpening: (field: "date" | "openingBalanceCents", value: unknown) => void;
  // The Category column can set a category, clear it, or turn the row into a
  // transfer by choosing another account. Handled distinctly from plain edits.
  onSetCategoryOrTransfer: (id: string, choice: CategoryChoice) => void;
  onDelete: (id: string) => void;
  // Right-click on a cell: report position, the column's header + displayed value,
  // and the row id so the container can show Copy / Add-to-Recurring actions.
  onCellContext?: (info: {
    x: number;
    y: number;
    field: string;
    headerName: string;
    displayValue: string;
    transactionId: string;
    isOpening: boolean;
    /** Ids of all currently selected transaction rows (excludes the opening row). */
    selectedTransactionIds: string[];
  }) => void;
  // Persisted ledger column widths (colId -> px) and a callback to save changes.
  columnWidths?: Record<string, number>;
  onColumnWidthsChange?: (widths: Record<string, number>) => void;
  /** Prior payees in this account, for inline Payee autocomplete. */
  payeeSuggestions?: string[];
  /** Prior memos in this account, for inline Memo autocomplete. */
  memoSuggestions?: string[];
  /** Fires with the ids of the currently selected transaction rows (no opening row). */
  onSelectionChange?: (ids: string[]) => void;
  /** Hide the running-balance column (e.g. Search results, where a per-account
   *  running balance across a filtered set is meaningless). */
  hideRunningBalance?: boolean;
  /**
   * Large-account mode. When `rowCount` is provided (and `getPage` is set), the
   * grid uses AG Grid's INFINITE row model: it holds only visible windows and
   * fetches them via `getPage(offset, limit)`, instead of loading every row.
   * `rows` is ignored in this mode. `bumpKey` forces the datasource to refresh
   * (e.g. after an edit/add/delete) — change it to reload visible pages.
   */
  rowCount?: number;
  getPage?: (
    offset: number,
    limit: number,
    sort?: { colId: string; dir: "asc" | "desc" } | null
  ) => Promise<LedgerRow[]>;
  bumpKey?: number;
  /** In infinite mode, whether the account has any reconciled row (opening-row lock). */
  accountHasReconciledOverride?: boolean;
  /**
   * Sort to apply when the grid mounts (e.g. on account switch). `null` means
   * unsorted. Omitted = the default chronological sort (date ascending).
   */
  sort?: LedgerSort | null;
  /** Fires when the user changes the sort column/direction (or clears it). */
  onSortChange?: (sort: LedgerSort | null) => void;
}

/** A single-column ledger sort. */
export interface LedgerSort {
  colId: string;
  dir: "asc" | "desc";
}

const DEFAULT_SORT: LedgerSort = { colId: "date", dir: "asc" };

// Flat row shape fed to AG Grid.
interface GridRow {
  id: string;
  date: string;
  payee: string;
  memo: string;
  categoryName: string; // display value for the category dropdown
  signedAmountCents: number;
  runningBalanceCents: number;
  isTransfer: boolean;
  isOpening: boolean;
  isSplit: boolean;
  // True when this is a split the current account does NOT own (it appears here
  // only as a transfer-leg counterparty — the "TO side"). Such rows are view-only.
  isForeignSplit: boolean;
  splitTooltip: string;
  /** True when this row is an investment trade leg (memo is derived, read-only). */
  isTrade: boolean;
  /** True when THIS account's side of the transaction is reconciled (green row). */
  reconciled: boolean;
  /** True when EITHER side is reconciled (locks date/amount/to-from edits). */
  reconcileLocked: boolean;
}

const NO_CATEGORY = "—";

// Sentinel id for the synthetic, read-only opening-balance row pinned to the top.
const OPENING_ROW_ID = "__opening__";

// Editable guard: true for real transaction rows (i.e. not the opening row).
function isTxRow(p: { data?: { isOpening?: boolean } }): boolean {
  return !p.data?.isOpening;
}

export function LedgerGrid({
  account,
  rows,
  categories,
  accounts,
  dark,
  onEdit,
  onEditOpening,
  onSetCategoryOrTransfer,
  onDelete,
  onCellContext,
  columnWidths,
  onColumnWidthsChange,
  payeeSuggestions,
  memoSuggestions,
  onSelectionChange,
  hideRunningBalance,
  rowCount,
  getPage,
  bumpKey,
  accountHasReconciledOverride,
  sort,
  onSortChange,
}: Props) {
  // Sort applied when the grid (re)mounts. Read via a ref so the user's own
  // sort changes don't rebuild columnDefs (which would reset column widths).
  const sortRef = useRef<LedgerSort | null>(sort === undefined ? DEFAULT_SORT : sort);
  sortRef.current = sort === undefined ? DEFAULT_SORT : sort;
  const onSortChangeRef = useRef(onSortChange);
  onSortChangeRef.current = onSortChange;
  // Keep the latest callbacks/data in refs so `columnDefs` can be built once and
  // stay referentially stable. If columnDefs changed identity on every edit (e.g.
  // because onSetCategoryOrTransfer depends on the ledger), AG Grid would re-apply
  // the definitions and reset user column widths (flex columns snap back).
  const onDeleteRef = useRef(onDelete);
  const onSetChoiceRef = useRef(onSetCategoryOrTransfer);
  const onCellContextRef = useRef(onCellContext);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const categoriesRef = useRef(categories);
  const otherAccountsRef = useRef<Account[]>([]);
  // Suggestion lists kept in refs so the (stable) columnDefs read current values.
  const payeeSuggestionsRef = useRef<string[]>([]);
  const memoSuggestionsRef = useRef<string[]>([]);
  payeeSuggestionsRef.current = payeeSuggestions ?? [];
  memoSuggestionsRef.current = memoSuggestions ?? [];
  onDeleteRef.current = onDelete;
  onSetChoiceRef.current = onSetCategoryOrTransfer;
  onCellContextRef.current = onCellContext;
  onSelectionChangeRef.current = onSelectionChange;
  categoriesRef.current = categories;
  // For liability accounts (credit card / loan) we flip the sign of displayed
  // amounts and balances so the ledger reads like a statement (charges positive,
  // payments negative). Stored data is unaffected; only display values change,
  // and edits persist the magnitude regardless of shown sign.
  const sign = displaySign(account.type);
  const accountNameById = useMemo(() => {
    const m = new Map<string, string>();
    accounts.forEach((a) => m.set(a.id, a.name));
    return m;
  }, [accounts]);

  // Accounts other than the one being viewed (candidate transfer counterparties).
  const otherAccounts = useMemo(
    () => accounts.filter((a) => a.id !== account.id),
    [accounts, account.id]
  );
  otherAccountsRef.current = otherAccounts;

  // Lookup of ledger rows by transaction id, so the category editor can open with
  // the row's current selection preselected. Kept in a ref because
  // cellEditorParams is a stable function that reads current data at edit time.
  const rowByIdRef = useRef<Map<string, LedgerRow>>(new Map());
  rowByIdRef.current = useMemo(() => {
    const m = new Map<string, LedgerRow>();
    for (const r of rows) if (r.transaction) m.set(r.transaction.id, r);
    return m;
  }, [rows]);

  // Encode a ledger row's current category/transfer selection for the editor:
  //   split -> "split"; transfer -> "acct:<other>"; category -> "cat:<id>"; else "none".
  const initialEditorValue = useCallback(
    (rowId: string): string => {
      const r = rowByIdRef.current.get(rowId);
      const t = r?.transaction;
      if (!t) return "none";
      if (r?.isSplit) return "split";
      const isTransfer = !!(t.fromAccountId && t.toAccountId);
      if (isTransfer) {
        const otherId = t.fromAccountId === account.id ? t.toAccountId : t.fromAccountId;
        return otherId ? `acct:${otherId}` : "none";
      }
      return t.categoryId ? `cat:${t.categoryId}` : "none";
    },
    [account.id]
  );

  // Build the display payee for a row. Transfers ignore any stored payee and show
  // the counterparty account with direction relative to the account being viewed:
  //   money leaving this account  -> "To <other account>"
  //   money entering this account -> "From <other account>"
  const payeeFor = useCallback(
    (r: LedgerRow): string => {
      const t = r.transaction!;
      const isTransfer = !!(t.fromAccountId && t.toAccountId);
      if (isTransfer) {
        if (t.fromAccountId === account.id) {
          const other = t.toAccountId ? accountNameById.get(t.toAccountId) : undefined;
          return `To ${other ?? "account"}`;
        }
        const other = t.fromAccountId ? accountNameById.get(t.fromAccountId) : undefined;
        return `From ${other ?? "account"}`;
      }
      // TO side of a split: the current account is a transfer-leg counterparty
      // (not the transaction's owner). Like a plain transfer, show the owning
      // account the money came FROM instead of the stored payee.
      const isForeignSplit =
        r.isSplit && t.fromAccountId !== account.id && t.toAccountId !== account.id;
      if (isForeignSplit) {
        const ownerId = t.fromAccountId ?? t.toAccountId ?? null;
        const other = ownerId ? accountNameById.get(ownerId) : undefined;
        return `From ${other ?? "account"}`;
      }
      // Owned split with a transfer leg (plus categories): auto-label the payee
      // after the transfer counterparty, like a plain transfer. Only when every
      // transfer leg targets the SAME other account (otherwise it's ambiguous, so
      // keep the stored payee). Direction from the leg sign: a negative (outflow)
      // transfer leg means money left this account → "To X"; positive → "From X".
      if (r.isSplit && r.splits && r.splits.length > 0) {
        const xferLegs = r.splits.filter((s) => s.transferAccountId != null);
        const targets = new Set(xferLegs.map((s) => s.transferAccountId as string));
        if (targets.size === 1) {
          const targetId = [...targets][0];
          const name = accountNameById.get(targetId) ?? "account";
          const net = xferLegs.reduce((sum, s) => sum + s.amountCents, 0);
          return net <= 0 ? `To ${name}` : `From ${name}`;
        }
      }
      return t.payee ?? "";
    },
    [account.id, accountNameById]
  );

  // Memo display: for a split, derive from the legs' memos (the transaction-level
  // memo isn't meaningful for splits). For an investment trade, show the security
  // (ticker/name) plus shares and price per share. Otherwise use the tx memo.
  const memoFor = useCallback((r: LedgerRow): string => {
    if (r.isSplit && r.splits && r.splits.length > 0) {
      const legMemos = r.splits.map((s) => (s.memo ?? "").trim()).filter((m) => m.length > 0);
      return legMemos.join(", ");
    }
    if (r.trade) {
      const t = r.trade;
      const security =
        t.symbol && t.symbol !== t.assetName ? `${t.symbol} ${t.assetName}` : t.symbol || t.assetName;
      // Sells store negative shares; display the magnitude (direction is shown by
      // the "Sell" payee and the negative Amount). Cash dividends have no shares.
      const shareCount = Math.abs(t.units);
      if (shareCount > 0) {
        const shares = Number(shareCount.toFixed(6)).toString();
        // Show the price when there is one (buy/sell/grant); 'Add shares' often has
        // no price, so show just the share count in that case.
        if (t.pricePerUnitCents > 0) {
          const price = formatCents(t.pricePerUnitCents, account.currency);
          return `${security} — ${shares} sh @ ${price}`;
        }
        return `${security} — ${shares} sh`;
      }
      return security;
    }
    return r.transaction?.memo ?? "";
  }, [account.currency]);
  const nameById = useMemo(() => {
    const m = new Map<string, string>();
    categories.forEach((c) => m.set(c.id, categoryDisplayName(c, categories)));
    return m;
  }, [categories]);

  // Category-column display value:
  //   split       -> "Split"
  //   transfer    -> the OTHER account
  //   otherwise   -> the income/expense category
  const categoryFor = useCallback(
    (r: LedgerRow): string => {
      if (r.isSplit) return "Split";
      const t = r.transaction!;
      const isTransfer = !!(t.fromAccountId && t.toAccountId);
      if (isTransfer) {
        const otherId = t.fromAccountId === account.id ? t.toAccountId : t.fromAccountId;
        return (otherId && accountNameById.get(otherId)) || "";
      }
      return t.categoryId ? nameById.get(t.categoryId) ?? NO_CATEGORY : NO_CATEGORY;
    },
    [account.id, accountNameById, nameById]
  );

  // Tooltip text listing a split's legs, one per line, e.g.
  //   "Interest $80.00\n→ Loan $420.00".
  const splitTooltipFor = useCallback(
    (r: LedgerRow): string => {
      if (!r.isSplit || !r.splits) return "";
      return r.splits
        .map((s) => {
          const label = s.categoryId
            ? nameById.get(s.categoryId) ?? "Category"
            : `→ ${(s.transferAccountId && accountNameById.get(s.transferAccountId)) || "account"}`;
          return `${label} ${formatCents(Math.abs(s.amountCents), account.currency)}`;
        })
        .join("\n");
    },
    [nameById, accountNameById, account.currency]
  );

  // True when the account has ANY reconciled transaction (owned side or a split
  // transfer leg targeting it). Used to lock/color the synthetic opening row.
  // In infinite mode we can't scan every row, so accept an override from the parent.
  const infinite = rowCount != null && getPage != null;
  const accountHasReconciled = useMemo(
    () =>
      accountHasReconciledOverride ??
      rows.some(
        (r) => r.kind === "transaction" && r.transaction && isReconciledForAccount(r.transaction, account.id, r.splits)
      ),
    [rows, account.id, accountHasReconciledOverride]
  );

  const toGridRow = useCallback(
    (r: LedgerRow): GridRow => {
      if (r.kind === "opening") {
        return {
          id: OPENING_ROW_ID,
          date: account.openingBalanceDate ?? account.createdAt.slice(0, 10),
          payee: "Opening balance",
          memo: "",
          categoryName: "",
          signedAmountCents: r.signedAmountCents * sign,
          runningBalanceCents: r.runningBalanceCents * sign,
          isTransfer: false,
          isOpening: true,
          isSplit: false,
          isForeignSplit: false,
          splitTooltip: "",
          isTrade: false,
          reconciled: accountHasReconciled,
          reconcileLocked: accountHasReconciled,
        };
      }
      const t = r.transaction!;
      return {
        id: t.id,
        date: t.date,
        payee: payeeFor(r),
        memo: memoFor(r),
        categoryName: categoryFor(r),
        // Amount cell: prefer a display-only override (Search shows the matched
        // split-leg amount) but keep the running balance from the true effect.
        signedAmountCents: (r.displayAmountCents ?? r.signedAmountCents) * sign,
        runningBalanceCents: r.runningBalanceCents * sign,
        isTransfer: !!(t.fromAccountId && t.toAccountId),
        isOpening: false,
        isSplit: !!r.isSplit,
        // A split the current account doesn't own (appears only via a transfer
        // leg) is view-only — its amount/fields must be edited from the owner.
        isForeignSplit:
          !!r.isSplit && t.fromAccountId !== account.id && t.toAccountId !== account.id,
        splitTooltip: splitTooltipFor(r),
        isTrade: !!r.trade,
        reconciled: isReconciledForAccount(t, account.id, r.splits),
        reconcileLocked: isReconciledEitherSide(t, r.splits),
      };
    },
    [account.openingBalanceDate, account.createdAt, account.id, sign, accountHasReconciled,
     payeeFor, memoFor, categoryFor, splitTooltipFor]
  );

  const rowData: GridRow[] = useMemo(
    () => rows.map((r) => toGridRow(r)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, toGridRow]
  );

  const money = useCallback(
    (p: ValueFormatterParams) =>
      p.value == null ? "" : formatCents(p.value as number, account.currency),
    [account.currency]
  );

  const columnDefs = useMemo<ColDef<GridRow>[]>(
    () => {
      const cols: ColDef<GridRow>[] = [
      // Date is editable for transactions and the opening row, but locked once a
      // transaction is reconciled.
      { field: "date", headerName: "Date", editable: (p) => !p.data?.reconcileLocked, width: 120 },
      {
        field: "payee",
        headerName: "Payee",
        // Payee is auto-generated for transfers ("From/To <account>") and for the
        // TO side of a split (a foreign transfer-leg counterparty), and set to the
        // action (Buy/Sell/…) for trades, so it's read-only in those cases. An
        // OWNED split still keeps a real stored payee, so it stays editable — and
        // reconciliation does NOT lock the payee (only date/amount/counterparty).
        editable: (p) =>
          isTxRow(p) &&
          !p.data?.isTransfer &&
          !p.data?.isForeignSplit &&
          !p.data?.isTrade,
        cellEditor: AutocompleteCellEditor,
        cellEditorParams: () => ({ suggestions: payeeSuggestionsRef.current }),
        flex: 1,
        minWidth: 130,
      },
      {
        field: "memo",
        headerName: "Memo",
        // A split's memo is derived from its legs, and a trade's memo shows the
        // security/shares/price, so both are read-only.
        editable: (p) => isTxRow(p) && !p.data?.isSplit && !p.data?.isTrade,
        cellEditor: AutocompleteCellEditor,
        cellEditorParams: () => ({ suggestions: memoSuggestionsRef.current }),
        flex: 1,
        minWidth: 130,
      },
      {
        field: "categoryName",
        headerName: "Category",
        // Not editable for a split viewed on its TO side (opens the read-only
        // viewer instead), nor for a reconciled TRANSFER (any change would alter
        // the locked counterparty). A reconciled non-transfer stays editable
        // (category only — transfer accounts are hidden in the picker).
        editable: (p) =>
          isTxRow(p) && !p.data?.isForeignSplit && !(p.data?.reconcileLocked && p.data?.isTransfer),
        width: 150,
        // Hovering a split row's Category cell lists the legs.
        tooltipValueGetter: (p) => (p.data?.isSplit ? p.data.splitTooltip : undefined),
        // Custom editor: categories on top, a divider, then accounts (transfers).
        cellEditor: CategoryAccountEditor,
        // Function form so we can capture the row id and commit the choice directly
        // (AG Grid's value plumbing can't round-trip our object choice reliably).
        cellEditorParams: (p: { data: GridRow }) => ({
          categories: categoriesRef.current,
          accounts: otherAccountsRef.current,
          // Preselect the row's current category/transfer/split in the list.
          initialValue: initialEditorValue(p.data.id),
          // Reconciled TRANSFER rows: hide transfer accounts so the locked
          // counterparty can't be changed. A reconciled non-transfer stays fully
          // editable (category OR convert to a transfer) — consistent with the
          // `editable` predicate above, and the new counterparty side is unreconciled.
          hideAccounts: !!p.data.reconcileLocked && !!p.data.isTransfer,
          // Which categories are offered is driven by the NORMALIZED (stored)
          // sign, not the display sign: a stored positive => income/both, a
          // stored negative => expense/both. For liability accounts the display
          // sign is flipped, so we read the raw row value (via rowByIdRef) rather
          // than p.data.signedAmountCents (which is display-signed).
          direction: ((rowByIdRef.current.get(p.data.id)?.signedAmountCents ?? 0) >= 0
            ? "income"
            : "expense") as "income" | "expense",
          onChoose: (choice: CategoryChoice) => onSetChoiceRef.current(p.data.id, choice),
        }),
        cellEditorPopup: true,
      },
      {
        field: "signedAmountCents",
        headerName: "Amount",
        // Editable for transactions and the opening-balance row, but NOT for a
        // split viewed on its TO side (counterparty) — edit it from the owner —
        // and NOT once reconciled.
        editable: (p: { data?: GridRow }) => !p.data?.isForeignSplit && !p.data?.reconcileLocked,
        width: 130,
        type: "rightAligned",
        valueFormatter: money,
        // Show the formatted dollars.cents value in the editor instead of the raw
        // integer cents; valueParser converts the typed string back to cents.
        cellEditor: "agTextCellEditor",
        cellEditorParams: { useFormatter: true },
        valueParser: (p: ValueParserParams) => {
          const cents = parseCents(String(p.newValue));
          return cents == null ? p.oldValue : cents;
        },
        cellClassRules: { neg: (p) => (p.value as number) < 0 },
      },
      {
        field: "runningBalanceCents",
        headerName: "Balance",
        editable: false,
        // Running balance is only meaningful in chronological order, so sorting by
        // it makes no sense — disable it in both client-side and infinite modes.
        sortable: false,
        width: 140,
        type: "rightAligned",
        valueFormatter: money,
        cellClassRules: { neg: (p) => (p.value as number) < 0 },
      },
      {
        headerName: "",
        width: 90,
        // Must return a React node (not a raw DOM element): returning an
        // HTMLElement here triggered React error #31 and blanked the window.
        cellRenderer: (p: { data?: GridRow }) =>
          // No Delete action on the synthetic opening-balance row, and nothing for
          // rows that haven't loaded yet (infinite row model shows blank cells for
          // pending rows, where `data` is undefined).
          !p.data || p.data.isOpening ? null : (
            <button
              className="secondary icon-btn"
              title="Delete transaction"
              aria-label="Delete transaction"
              onClick={() => onDeleteRef.current(p.data!.id)}
            >
              <TrashIcon />
            </button>
          ),
      },
      ];
      // Apply the remembered sort (date ascending by default) to its column;
      // every other column starts unsorted.
      const s = sortRef.current;
      for (const c of cols) {
        if (c.field) c.sort = s && s.colId === c.field ? s.dir : null;
      }
      // Search results hide the running-balance column (a per-account running
      // balance over a filtered set is meaningless).
      return hideRunningBalance
        ? cols.filter((c) => c.field !== "runningBalanceCents")
        : cols;
    },
    // Stable across edits: volatile callbacks/data are read via refs so edits
    // don't recreate the column definitions and reset user column widths. Rebuilt
    // when the grid remounts (account switch or client/infinite mode change) so
    // the remounted grid picks up the current remembered sort.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [money, hideRunningBalance, account.id, infinite]
  );

  // Report user sort changes so the parent can carry them across accounts.
  const onSortChanged = useCallback((e: SortChangedEvent) => {
    const cb = onSortChangeRef.current;
    if (!cb) return;
    const col = e.api.getColumnState().find((c) => c.sort === "asc" || c.sort === "desc");
    cb(col && col.colId ? { colId: col.colId, dir: col.sort as "asc" | "desc" } : null);
  }, []);

  // Client-side mode: keep the synthetic opening row at the OLDEST end of the
  // ledger — last when sorted by date newest-first, first for any other sort (or
  // none). The infinite mode's server-side sortLedgerRows applies the same rule.
  const postSortRows = useCallback((params: PostSortRowsParams<GridRow>) => {
    const nodes = params.nodes;
    const i = nodes.findIndex((n) => n.data?.isOpening);
    if (i < 0) return;
    const [opening] = nodes.splice(i, 1);
    const dateDesc = params.api
      .getColumnState()
      .some((c) => c.colId === "date" && c.sort === "desc");
    if (dateDesc) nodes.push(opening);
    else nodes.unshift(opening);
  }, []);

  const onCellValueChanged = useCallback(
    (e: CellValueChangedEvent<GridRow>) => {
      const field = e.colDef.field as keyof GridRow;
      const id = e.data.id;
      // Opening-balance row edits update the account, not a transaction.
      if (e.data.isOpening) {
        if (field === "signedAmountCents") {
          // Convert the displayed (sign-flipped) amount back to the stored value.
          onEditOpening("openingBalanceCents", Number(e.newValue) * sign);
        } else if (field === "date") {
          onEditOpening("date", e.newValue);
        }
        return;
      }
      if (field === "signedAmountCents") {
        onEdit(id, "amountCents", e.newValue);
      } else if (field === "date" || field === "payee" || field === "memo") {
        onEdit(id, field, e.newValue);
      }
    },
    [onEdit, onEditOpening, sign]
  );

  // AG Grid API + saved-width application. Applying explicit widths overrides the
  // flex sizing, which is also what stops columns snapping back after an edit.
  const gridApiRef = useRef<GridReadyEvent["api"] | null>(null);

  const applySavedWidths = useCallback(() => {
    const api = gridApiRef.current;
    if (!api || !columnWidths) return;
    const state = Object.entries(columnWidths).map(([colId, width]) => ({
      colId,
      width,
      flex: null, // clear flex so the explicit width sticks
    }));
    if (state.length > 0) {
      api.applyColumnState({ state });
    }
  }, [columnWidths]);

  const onGridReady = useCallback(
    (e: GridReadyEvent) => {
      gridApiRef.current = e.api;
      applySavedWidths();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [applySavedWidths]
  );

  // ---- Infinite row model datasource (large-account mode) ----
  // Keep a ref to the latest getPage/mapper so the datasource object stays stable
  // while always calling current closures. rowByIdRef accumulates loaded rows so
  // the category editor can preselect the row's current value.
  const getPageRef = useRef(getPage);
  getPageRef.current = getPage;
  const toGridRowRef = useRef(toGridRow);
  toGridRowRef.current = toGridRow;
  const rowCountRef = useRef(rowCount);
  rowCountRef.current = rowCount;

  const datasourceRef = useRef<{ getRows: (params: {
    startRow: number; endRow: number;
    sortModel?: Array<{ colId: string; sort: "asc" | "desc" }>;
    successCallback: (rows: GridRow[], lastRow?: number) => void;
    failCallback: () => void;
  }) => void } | null>(null);
  if (datasourceRef.current == null) {
    datasourceRef.current = {
      getRows: (params) => {
        const fetch = getPageRef.current;
        const total = rowCountRef.current ?? 0;
        if (!fetch) {
          params.successCallback([], 0);
          return;
        }
        const limit = params.endRow - params.startRow;
        const sm = params.sortModel && params.sortModel.length > 0 ? params.sortModel[0] : null;
        const sort = sm ? { colId: sm.colId, dir: sm.sort } : null;
        fetch(params.startRow, limit, sort)
          .then((ledgerRows) => {
            const gridRows = ledgerRows.map((r) => {
              const gr = toGridRowRef.current(r);
              if (r.transaction) rowByIdRef.current.set(r.transaction.id, r);
              return gr;
            });
            const lastRow =
              params.startRow + gridRows.length < total ? undefined : total;
            params.successCallback(gridRows, lastRow);
          })
          .catch(() => params.failCallback());
      },
    };
  }

  // After a data change (bumpKey) — an edit/add/delete — refresh the infinite
  // cache so changed rows and shifted running balances reload. The grid is NOT
  // remounted on an edit (its key is account-scoped), so purge its cache here.
  // Attachment on mount/account-switch is handled by the datasource prop + key.
  const firstBumpRef = useRef(bumpKey);
  useEffect(() => {
    if (!infinite) return;
    const api = gridApiRef.current;
    if (!api) return;
    // Skip the initial mount (the datasource prop already loaded the first block).
    if (firstBumpRef.current === bumpKey) return;
    firstBumpRef.current = bumpKey;
    api.setRowCount(rowCount ?? 0, false);
    api.purgeInfiniteCache();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bumpKey]);

  // Client-side mode: AG Grid applies new rowData immutably (getRowId is set), so
  // it refreshes cell values for existing rows but does NOT re-run getRowClass.
  // That left the green "row-reconciled" class stuck after un-reconciling (and the
  // reverse after reconciling). Redraw rows on a data change so getRowClass is
  // re-evaluated against the latest `reconciled` flag.
  useEffect(() => {
    if (infinite) return;
    const api = gridApiRef.current;
    if (!api) return;
    api.redrawRows();
  }, [infinite, rowData]);

  // Saved widths may arrive after the grid is ready (settings load asynchronously),
  // so re-apply whenever they change and the grid exists.
  useEffect(() => {
    applySavedWidths();
  }, [applySavedWidths]);

  const onColumnResized = useCallback(
    (e: ColumnResizedEvent) => {
      // Only persist when the user finished a manual drag (avoids autosize/flex noise).
      if (!e.finished || e.source !== "uiColumnResized") return;
      const api = gridApiRef.current;
      if (!api || !onColumnWidthsChange) return;
      const widths: Record<string, number> = {};
      for (const c of api.getColumnState()) {
        if (c.colId && typeof c.width === "number") widths[c.colId] = c.width;
      }
      onColumnWidthsChange(widths);
    },
    [onColumnWidthsChange]
  );

  // Right-click on a cell: translate the AG Grid event into a container callback.
  // The "value" fields are formatted for money columns so Copy yields what the
  // user sees ("$1,200.00") rather than raw integer cents.
  const onCellContextMenu = useCallback(
    (e: CellContextMenuEvent<GridRow>) => {
      const cb = onCellContextRef.current;
      const me = e.event as MouseEvent | undefined;
      if (!cb || !me || !e.data) return;
      me.preventDefault();
      const field = (e.colDef.field as string) ?? "";
      const isMoney = field === "signedAmountCents" || field === "runningBalanceCents";
      const displayValue = isMoney
        ? formatCents(Number(e.value ?? 0), account.currency)
        : String(e.value ?? "");
      // Ids of the currently selected transaction rows (exclude the opening row).
      const selectedTransactionIds: string[] = [];
      gridApiRef.current?.getSelectedNodes().forEach((n) => {
        const d = n.data as GridRow | undefined;
        if (d && !d.isOpening) selectedTransactionIds.push(d.id);
      });
      cb({
        x: me.clientX,
        y: me.clientY,
        field,
        headerName: (e.colDef.headerName as string) || field,
        displayValue,
        transactionId: e.data.id,
        isOpening: !!e.data.isOpening,
        selectedTransactionIds,
      });
    },
    [account.currency]
  );

  // Double-clicking the Category of a TO-side (foreign) split can't edit it (the
  // cell is non-editable); open the read-only split viewer instead.
  const onCellDoubleClicked = useCallback((e: CellDoubleClickedEvent<GridRow>) => {
    if (!e.data) return;
    if (e.colDef.field === "categoryName" && e.data.isForeignSplit) {
      onSetChoiceRef.current(e.data.id, { kind: "split" });
    }
  }, []);

  return (
    <div className={"grid-wrap " + (dark ? "ag-theme-alpine-dark" : "ag-theme-alpine")}>
      <AgGridReact<GridRow>
        key={infinite ? `inf:${account.id}` : `cs:${account.id}`}
        theme="legacy"
        {...(infinite
          ? {
              rowModelType: "infinite" as const,
              datasource: datasourceRef.current!,
              cacheBlockSize: 100,
              cacheOverflowSize: 2,
              maxConcurrentDatasourceRequests: 2,
              infiniteInitialRowCount: rowCount ?? 1,
              maxBlocksInCache: 100,
            }
          : { rowData })}
        columnDefs={columnDefs}
        onCellValueChanged={onCellValueChanged}
        onCellContextMenu={onCellContextMenu}
        onCellDoubleClicked={onCellDoubleClicked}
        preventDefaultOnContextMenu
        onGridReady={onGridReady}
        onColumnResized={onColumnResized}
        onSortChanged={onSortChanged}
        {...(infinite ? {} : { postSortRows })}
        onSelectionChanged={(e) => {
          const ids = e.api
            .getSelectedRows()
            .map((r) => (r as GridRow).id)
            .filter((id) => id !== account.id); // exclude the opening-balance row
          onSelectionChangeRef.current?.(ids);
        }}
        getRowId={(p) => p.data.id}
        getRowClass={(p) => (p.data?.reconciled ? "row-reconciled" : undefined)}
        rowSelection="multiple"
        isRowSelectable={(node) => !node.data?.isOpening}
        suppressRowClickSelection={false}
        enableBrowserTooltips
        stopEditingWhenCellsLoseFocus
      />
    </div>
  );
}
