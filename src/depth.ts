import { round, roundPrice } from "./analysis.ts";
import type { Book, Market } from "./market.ts";

/** Hyperliquid shows 20 levels a side. For a larger order, the next book groups prices into wider steps and so reaches further. */
export const BOOK_STEPS = [undefined, 4, 3, 2] as const;

/**
 * Fills an order against the books, the finest first. A coarser book only adds the size the finer ones did not show,
 * and its prices are rounded against the order, so the answer never looks cheaper than it is. undefined: not enough size.
 */
export function orderCost(market: Market, books: Book[], side: "buy" | "sell", usd: number) {
  const best = books[0];
  if (!best?.bids[0] || !best.asks[0]) return undefined;
  const mid = (best.bids[0].price + best.asks[0].price) / 2;
  let left = usd, size = 0, seen = 0, worst = 0;
  for (const book of books) {
    let shown = 0;
    for (const level of side === "buy" ? book.asks : book.bids) {
      shown += level.size;
      if (shown <= seen) continue;
      const take = Math.min(shown - seen, left / level.price);
      size += take; left -= take * level.price; seen = shown;
      worst = side === "buy" ? Math.max(worst, level.price) : Math.min(worst || Infinity, level.price);
      if (left <= usd * 1e-9) {
        const average = usd / size;
        const costPct = (side === "buy" ? average / mid - 1 : 1 - average / mid) * 100;
        return {
          coin: market.coin, market: market.market, side, usd,
          size: roundPrice(size), midPrice: roundPrice(mid), averagePrice: roundPrice(average), worstPrice: roundPrice(worst),
          spreadPct: round(((best.asks[0].price - best.bids[0].price) / mid) * 100, 5),
          costPct: round(costPct, 5), costUsd: round((usd * costPct) / 100),
          bookTime: new Date(best.time).toISOString(),
          assumptions: "A market order filled at once against the visible order book, measured from the middle price. Hyperliquid's own trading fee is not included. The book changes every moment.",
        };
      }
    }
  }
  return undefined;
}
