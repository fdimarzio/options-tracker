// api/_lib/schwabCash.js
// Classification of Schwab's cash records, shared by the live importer
// (api/auto-import.js) and scripts/backfill-stock-transactions.js so the two
// cannot disagree about the same record.
//
// Schwab sends dividends and interest under one type, DIVIDEND_OR_INTEREST, with
// no structured field that separates them; only the description does. Bank
// interest reads "SCHWAB1 INT mm/dd-mm/dd"; dividends carry the company name.

const INTEREST_DESC = /^SCHWAB\d* INT\b|\bINTEREST\b/i;
const TAX_DESC = /\bTAX\b|WITHH/i;

/**
 * Returns the stock_transactions.transaction_type for a Schwab cash record, or
 * null when the record's type is not one this function classifies. An amount
 * whose sign contradicts the type comes back as OTHER so that it stays visible
 * instead of being guessed at.
 */
export function classifySchwabCash(tx) {
  const net  = tx?.netAmount || 0;
  const desc = (tx?.description || "").trim();

  if (tx?.type === "CASH_DISBURSEMENT") return net < 0 ? "WITHDRAWAL" : "OTHER";

  if (tx?.type === "DIVIDEND_OR_INTEREST") {
    if (net < 0 && TAX_DESC.test(desc)) return "TAX_WITHHOLDING";
    if (INTEREST_DESC.test(desc)) return "INTEREST";
    return net > 0 ? "DIVIDEND" : "OTHER";
  }

  return null;
}
