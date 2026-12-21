import { useCallback, useEffect, useMemo, useState } from "react";
import type { Account, AggregateData, Category, LedgerRow, LedgerTradeInfo, Transaction, TransactionSplit } from "../shared/types";
import { buildLedger } from "../core/balances";
import { LedgerGrid } from "./LedgerGrid";
import { isReconciledEitherSide, isReconciledForAccount } from "../core/reconcile";
import { ConfirmDialog } from "./ConfirmDialog";
import type { CategoryChoice } from "./CategoryAccountEditor";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { categoryOptions } from "../core/categories";
import type { SearchCriteria } from "../core/search";
import { searchTransactionIds, accountsWithMatches, UNCATEGORIZED_CATEGORY_ID } from "../core/search";

interface Props {
  data: AggregateData;
  criteria: SearchCriteria;
  dark: boolean;
  onClose: () => void;
  /** Re-fetch aggregate data (after an edit) so results stay current. */
  onReload: () => void;
  onToast: (msg: string) => void;
  /**
   * Open the split editor for a result. Delegated to the app (which owns the
   * split editor + loan auto-split), scoped to the result's owning account.
   */
  onEditSplit: (
    tx: Transaction,
    account: Account,
    isSplit: boolean,
    splits: TransactionSplit[] | undefined,
    signedTotalCents: number
  ) => void;
  /**
   * A result is being pointed at an installment/BNPL account (an outflow). The
   * app opens the plan-apply dialog seeded with this transaction, rewriting it
   * as a plan-attributed split instead of a plain transfer.
   */
  onApplyToInstallment: (
    installment: Account,
    tx: { id: string; amountCents: number; date: string; fromAccountId: string | null }
  ) => void;
}

/**
 * A modal ledger view of search results. Because the ledger grid is
 * single-account (signs/perspective are per account), results are grouped by
 * account and each group renders its own LedgerGrid — reusing the exact same
 * table and inline-edit mechanisms as the main ledger. Edits are account-scoped
 * and reload the search data on success.
 */
export function SearchResults({ data, criteria, dark, onClose, onReload, onToast, onEditSplit, onApplyToInstallment }: Props) {
  const matchingIds = useMemo(() => searchTransactionIds(data, criteria), [data, criteria]);
  const groupAccountIds = useMemo(
    () => {
      // For category searches, list each transaction only under the accounts it
      // directly owns (not accounts reached via a split transfer leg).
      const byCategory = !!criteria.categoryId || (criteria.categoryIds?.length ?? 0) > 0;
      return accountsWithMatches(data, matchingIds, criteria.accountId, byCategory);
    },
    [data, matchingIds, criteria.accountId, criteria.categoryId, criteria.categoryIds]
  );

  // Investment trade info (ticker/shares/price) for the matched transactions, so
  // trade rows show the same derived memo as the main ledger. AggregateData has
  // no investment data, so we fetch it for the matched ids (Option 2).
  const [tradeByTxn, setTradeByTxn] = useState<Map<string, LedgerTradeInfo>>(new Map());
  useEffect(() => {
    const ids = [...matchingIds];
    if (ids.length === 0) {
      setTradeByTxn(new Map());
      return;
    }
    let alive = true;
    void window.ledger
      .tradeInfoByTxnIds(ids)
      .then((rec) => {
        if (alive) setTradeByTxn(new Map(Object.entries(rec)));
      })
      .catch(() => {
        if (alive) setTradeByTxn(new Map());
      });
    return () => {
      alive = false;
    };
  }, [matchingIds]);

  const accountById = useMemo(() => {
    const m = new Map<string, Account>();
    data.accounts.forEach((a) => m.set(a.id, a));
    return m;
  }, [data.accounts]);

  const splitsByTx = useMemo(() => {
    const m = new Map<string, TransactionSplit[]>();
    for (const s of data.splits) {
      if (s.deletedAt != null) continue;
      const arr = m.get(s.transactionId) ?? [];
      arr.push(s);
      m.set(s.transactionId, arr);
    }
    return m;
  }, [data.splits]);

  // The set of category ids the search matched on (single categoryId or the
  // categoryIds set from a pie double-click). Used to show the matched split-leg
  // amount instead of the whole transaction total. Excludes the Uncategorized
  // sentinel (that isn't a real category to sum).
  const matchedCategorySet = useMemo(() => {
    const ids = new Set<string>();
    if (criteria.categoryId && criteria.categoryId !== UNCATEGORIZED_CATEGORY_ID) ids.add(criteria.categoryId);
    for (const id of criteria.categoryIds ?? []) {
      if (id !== UNCATEGORIZED_CATEGORY_ID) ids.add(id);
    }
    return ids;
  }, [criteria.categoryId, criteria.categoryIds]);

  // Build the matching ledger rows for one account (real transaction rows only;
  // the synthetic opening row is never a search result).
  const rowsForAccount = useCallback(
    (account: Account): LedgerRow[] => {
      const rows = buildLedger(account, data.transactions, splitsByTx, tradeByTxn);
      // For category searches (e.g. a pie drill-down), list a transaction only
      // under the account that owns it (its from/to account), not under accounts
      // that only receive a split transfer leg. Otherwise a paycheck deposited to
      // checking also shows in the 401(k) group via its 401(k) deduction leg.
      const ownedOnly = matchedCategorySet.size > 0;
      const matched = rows.filter(
        (r) =>
          r.kind === "transaction" &&
          r.transaction &&
          matchingIds.has(r.transaction.id) &&
          (!ownedOnly ||
            r.transaction.fromAccountId === account.id ||
            r.transaction.toAccountId === account.id)
      );
      if (matchedCategorySet.size === 0) return matched;
      // When the search matched a category, a split transaction should show only
      // the matched legs' amount (not the whole transaction). Sum the legs whose
      // category is in the matched set; leave non-split / unmatched rows as-is.
      return matched.map((r) => {
        if (!r.isSplit || !r.splits || r.splits.length === 0) return r;
        const legs = r.splits.filter(
          (s) => s.deletedAt == null && s.categoryId != null && matchedCategorySet.has(s.categoryId)
        );
        if (legs.length === 0) return r; // matched via something else (memo, etc.)
        const legSum = legs.reduce((sum, s) => sum + s.amountCents, 0);
        return { ...r, displayAmountCents: legSum };
      });
    },
    [data.transactions, splitsByTx, matchingIds, tradeByTxn, matchedCategorySet]
  );

  // Account-scoped edit handlers (mirror the main ledger, minus opening-row edits
  // which don't occur here). Each reloads the search data afterward.
  const editFor = useCallback(
    (account: Account) =>
      async (
        id: string,
        field: "date" | "payee" | "memo" | "amountCents" | "categoryId",
        value: unknown
      ) => {
        try {
          if (field === "amountCents") {
            await window.ledger.updateTransaction({ id, amountCents: Math.abs(Number(value)) });
          } else if (field === "categoryId") {
            await window.ledger.updateTransaction({ id, categoryId: (value as string) ?? null });
          } else {
            await window.ledger.updateTransaction({ id, [field]: value } as never);
          }
          onReload();
        } catch (e) {
          onToast(e instanceof Error ? e.message : "Edit failed.");
        }
        void account;
      },
    [onReload, onToast]
  );

  const setCategoryFor = useCallback(
    (account: Account) => async (id: string, choice: CategoryChoice) => {
      if (choice.kind === "split") {
        // Delegate to the app's split editor (which handles the loan auto-split),
        // scoped to this result's owning account. Look up the row for its
        // owning-signed total and current split state.
        const row = rowsForAccount(account).find((r) => r.transaction?.id === id);
        const tx = row?.transaction ?? data.transactions.find((t) => t.id === id) ?? null;
        if (!tx) return;
        onEditSplit(
          tx,
          account,
          !!row?.isSplit,
          row?.splits,
          row?.signedAmountCents ?? 0
        );
        return;
      }
      const tx = data.transactions.find((t) => t.id === id);
      if (!tx) return;
      const accountIsFrom = tx.fromAccountId === account.id;
      try {
        if (choice.kind === "transfer") {
          const target = data.accounts.find((a) => a.id === choice.accountId);
          const row = rowsForAccount(account).find((r) => r.transaction?.id === id);
          // Transfer INTO an installment/BNPL account: this is a plan payment.
          // Hand off to the app's plan-apply dialog seeded with THIS transaction,
          // which rewrites it as a plan-attributed split (principal + interest)
          // instead of committing a plain transfer. Mirrors the ledger handler.
          const outflow = accountIsFrom || (row?.signedAmountCents ?? 0) < 0;
          if (target?.type === "installment" && outflow) {
            onApplyToInstallment(target, {
              id: tx.id,
              amountCents: Math.abs(tx.amountCents),
              date: tx.date,
              fromAccountId: accountIsFrom ? account.id : tx.fromAccountId,
            });
            return;
          }
          // Fire the loan auto-split for any NON-SPLIT outflow changed to a loan
          // transfer (uncategorized or categorized); only existing splits are exempt.
          const notSplit = !row?.isSplit;
          const autoLoanSplit = target?.type === "loan" && notSplit && outflow;

          await window.ledger.updateTransaction({
            id,
            categoryId: null,
            fromAccountId: accountIsFrom ? account.id : choice.accountId,
            toAccountId: accountIsFrom ? choice.accountId : account.id,
            splits: [],
          });
          onReload();

          if (autoLoanSplit) {
            // The transaction is now a transfer to the loan; open the split editor
            // with the auto principal/interest split. Refetch its signed total.
            const updated = (await window.ledger.getLedger(account.id)).find(
              (r) => r.transaction?.id === id
            );
            if (updated?.transaction) {
              onEditSplit(updated.transaction, account, false, undefined, updated.signedAmountCents);
            }
          }
          return;
        }
        await window.ledger.updateTransaction({
          id,
          categoryId: choice.kind === "category" ? choice.categoryId : null,
          fromAccountId: accountIsFrom ? account.id : null,
          toAccountId: accountIsFrom ? null : account.id,
          splits: [],
        });
        onReload();
      } catch (e) {
        onToast(e instanceof Error ? e.message : "Change failed.");
      }
    },
    [data.transactions, data.accounts, onReload, onToast, rowsForAccount, onEditSplit, onApplyToInstallment]
  );

  const deleteFor = useCallback(
    () => async (id: string) => {
      // Reconciled transactions are locked against deletion (either side). Rather
      // than silently doing nothing, tell the user to un-reconcile it first.
      const tx = data.transactions.find((t) => t.id === id);
      if (tx && isReconciledEitherSide(tx, splitsByTx.get(id))) {
        setReconciledBlock(true);
        return;
      }
      try {
        await window.ledger.deleteTransaction(id);
        onReload();
      } catch (e) {
        onToast(e instanceof Error ? e.message : "Could not delete the transaction.");
      }
    },
    [onReload, onToast, data.transactions, splitsByTx]
  );

  // Context menu (right-click) state for the search grids.
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(
    null
  );
  // True when the user tried to delete a reconciled transaction (shows a notice).
  const [reconciledBlock, setReconciledBlock] = useState(false);
  // Pending un-reconcile confirmation: the owning account plus the reconciled
  // transaction ids to clear on THIS account's side.
  const [pendingUnreconcile, setPendingUnreconcile] = useState<
    { account: Account; ids: string[] } | null
  >(null);

  const confirmUnreconcile = useCallback(async () => {
    if (!pendingUnreconcile || pendingUnreconcile.ids.length === 0) return;
    const { account, ids } = pendingUnreconcile;
    setPendingUnreconcile(null);
    try {
      await window.ledger.setTransactionsReconciled(ids, account.id, false);
      onReload();
      onToast(`Un-reconciled ${ids.length} transaction${ids.length === 1 ? "" : "s"}.`);
    } catch (e) {
      onToast(e instanceof Error ? e.message : "Could not un-reconcile.");
    }
  }, [pendingUnreconcile, onReload, onToast]);

  // Bulk-apply a category/uncategorized/transfer to the given rows in an account.
  const bulkSetCategory = useCallback(
    async (account: Account, ids: string[], choice: CategoryChoice) => {
      if (choice.kind === "split") return;
      try {
        const updates = ids.flatMap((id) => {
          const t = data.transactions.find((tx) => tx.id === id);
          if (!t) return [];
          const accountIsFrom = t.fromAccountId === account.id;
          if (choice.kind === "transfer") {
            return [
              {
                id,
                categoryId: null,
                fromAccountId: accountIsFrom ? account.id : choice.accountId,
                toAccountId: accountIsFrom ? choice.accountId : account.id,
                splits: [],
              },
            ];
          }
          return [
            {
              id,
              categoryId: choice.kind === "category" ? choice.categoryId : null,
              fromAccountId: accountIsFrom ? account.id : null,
              toAccountId: accountIsFrom ? null : account.id,
              splits: [],
            },
          ];
        });
        await window.ledger.bulkUpdateTransactions(updates);
        onReload();
        onToast(`Updated ${ids.length} transaction(s).`);
      } catch (e) {
        onToast(e instanceof Error ? e.message : "Bulk category change failed.");
      }
    },
    [data.transactions, onReload, onToast]
  );

  const bulkDelete = useCallback(
    async (ids: string[]) => {
      await window.ledger.bulkDeleteTransactions(ids);
      onReload();
      onToast(`Deleted ${ids.length} transaction(s).`);
    },
    [onReload, onToast]
  );

  // Build the Bulk Category submenu (Uncategorized, disabled Split, categories,
  // transfer accounts) for an account + selected ids.
  const bulkCategorySubmenu = useCallback(
    (account: Account, ids: string[]): ContextMenuItem[] => {
      const cats: ContextMenuItem[] = categoryOptions(data.categories as Category[]).map((o) => ({
        label: o.display,
        onClick: () =>
          void bulkSetCategory(account, ids, {
            kind: "category",
            categoryId: o.category.id,
            label: o.display,
          }),
      }));
      const accts: ContextMenuItem[] = data.accounts
        .filter((a) => a.id !== account.id)
        .map((a) => {
          // Installment/BNPL accounts require a per-transaction principal/interest
          // allocation (the Apply-payment dialog), which can't be applied in bulk,
          // so they're disabled here rather than silently posting plain transfers.
          const isInstallment = a.type === "installment";
          return {
            label: isInstallment ? `→ ${a.name} (use Apply payment)` : `→ ${a.name}`,
            disabled: isInstallment,
            onClick: isInstallment
              ? undefined
              : () =>
                  void bulkSetCategory(account, ids, { kind: "transfer", accountId: a.id, label: a.name }),
          };
        });
      return [
        {
          label: "— Uncategorized —",
          onClick: () => void bulkSetCategory(account, ids, { kind: "none" }),
        },
        { label: "Split… (not available in bulk)", disabled: true },
        ...cats,
        ...accts,
      ];
    },
    [data.categories, data.accounts, bulkSetCategory]
  );

  // Right-click handler for a grid: Copy, Bulk Category, Bulk Delete.
  const cellContextFor = useCallback(
    (account: Account) =>
      (info: {
        x: number;
        y: number;
        headerName: string;
        displayValue: string;
        isOpening: boolean;
        transactionId: string;
        selectedTransactionIds: string[];
      }) => {
        const items: ContextMenuItem[] = [];
        if (info.displayValue) {
          items.push({
            label: `Copy ${info.headerName || "field"}`,
            onClick: () => void navigator.clipboard.writeText(info.displayValue),
          });
        }
        const ids = info.selectedTransactionIds;
        if (ids.length > 1) {
          items.push({
            label: `Bulk Category (${ids.length})`,
            submenu: bulkCategorySubmenu(account, ids),
          });
          items.push({ label: `Bulk Delete (${ids.length})`, onClick: () => void bulkDelete(ids) });
        }
        // "Un-reconcile" — clear THIS account's reconcile bit for the reconciled
        // rows among the selection (or the right-clicked row). Mirrors the ledger.
        if (!info.isOpening) {
          const sel = ids.length > 1 ? ids : [info.transactionId];
          const reconciledIds = sel.filter((id) => {
            const tx = data.transactions.find((t) => t.id === id);
            return tx ? isReconciledForAccount(tx, account.id, splitsByTx.get(id)) : false;
          });
          if (reconciledIds.length > 0) {
            items.push({
              label: reconciledIds.length > 1 ? `Un-reconcile (${reconciledIds.length})` : "Un-reconcile",
              onClick: () => setPendingUnreconcile({ account, ids: reconciledIds }),
            });
          }
        }
        if (items.length === 0) return;
        setMenu({ x: info.x, y: info.y, items });
      },
    [bulkCategorySubmenu, bulkDelete, data.transactions, splitsByTx]
  );

  const total = groupAccountIds.reduce(
    (n, aid) => n + rowsForAccount(accountById.get(aid)!).length,
    0
  );

  return (
    <div
      className="dialog-backdrop"
      onClick={(e) => {
        // Only close when the backdrop itself is clicked. Nested overlays
        // (context menu, confirm dialog) render inside this backdrop, and their
        // click events bubble up here — without this guard, opening the
        // Un-reconcile confirmation (or clicking its backdrop) would also
        // dismiss the whole Search Results dialog.
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dialog search-results"
        style={{ width: "min(1100px, 94vw)", minHeight: "50vh", maxHeight: "90vh" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <h3 style={{ margin: 0 }}>Search Results</h3>
          <span className="account-type">{total} match{total === 1 ? "" : "es"}</span>
          <span style={{ flex: 1 }} />
          <button className="secondary icon-btn" onClick={onClose} title="Close" aria-label="Close">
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
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {total === 0 ? (
          <div className="empty">No transactions match your search.</div>
        ) : (
          <div
            style={{
              overflow: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 16,
              flex: 1,
              minHeight: 0,
            }}
          >
            {groupAccountIds.map((aid) => {
              const account = accountById.get(aid)!;
              const rows = rowsForAccount(account);
              if (rows.length === 0) return null;
              // Size each grid to its content in pixels (capped) rather than
              // relying on a flex-height chain through the dialog — the latter
              // collapsed to zero height for a single group, showing a blank
              // table. A single group gets a taller cap so it fills more space.
              const single = groupAccountIds.length === 1;
              const boxHeight = single
                ? Math.min(560, Math.max(240, 84 + rows.length * 34))
                : Math.min(360, 84 + rows.length * 34);
              return (
                <div key={aid}>
                  <div className="account-type" style={{ marginBottom: 4 }}>
                    {account.name} · {rows.length} match{rows.length === 1 ? "" : "es"}
                  </div>
                  <div className="search-grid-box" style={{ height: boxHeight }}>
                    <LedgerGrid
                      account={account}
                      rows={rows}
                      categories={data.categories as Category[]}
                      accounts={data.accounts}
                      dark={dark}
                      onEdit={editFor(account)}
                      onEditOpening={() => {}}
                      onSetCategoryOrTransfer={setCategoryFor(account)}
                      onDelete={deleteFor()}
                      onCellContext={cellContextFor(account)}
                      hideRunningBalance
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      )}
      {reconciledBlock && (
        <ConfirmDialog
          title="Can't delete a reconciled transaction"
          message="This transaction is reconciled, so it's locked against deletion. Un-reconcile it first (in the account's Reconcile dialog, or via the right-click Un-reconcile action in the ledger), then delete it."
          confirmLabel="OK"
          destructive={false}
          onConfirm={() => setReconciledBlock(false)}
          onCancel={() => setReconciledBlock(false)}
        />
      )}
      {pendingUnreconcile && pendingUnreconcile.ids.length > 0 && (
        <ConfirmDialog
          title="Un-reconcile?"
          message={
            `This will clear the reconciled flag for ${pendingUnreconcile.ids.length} transaction` +
            `${pendingUnreconcile.ids.length === 1 ? "" : "s"} on “${pendingUnreconcile.account.name}”. ` +
            `They'll become editable and deletable again. Continue?`
          }
          confirmLabel="Un-reconcile"
          destructive={false}
          onConfirm={confirmUnreconcile}
          onCancel={() => setPendingUnreconcile(null)}
        />
      )}
    </div>
  );
}
