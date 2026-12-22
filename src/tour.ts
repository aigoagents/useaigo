import { spentToday, unitsToUsd, type Limits } from "./budget.ts";
import { createBuyer, type BuyerOptions } from "./buyer.ts";

export const TOUR_OPTIONS = {
  coin: { type: "string" },
  side: { type: "string" },
  leverage: { type: "string", default: "3" },
  margin: { type: "string", default: "100" },
} as const;
export interface TourChoices { coin?: string | undefined; side?: string | undefined; leverage: string; margin: string }

/** Buys what is needed to judge one market and prints a short report. Returns the exit code. */
export async function tour(baseUrl: string, key: `0x${string}`, limits: Limits, choices: TourChoices, say: (line: string) => void = console.log, seal: BuyerOptions = {}): Promise<number> {
  const buy = createBuyer(baseUrl, key, limits, say, seal);
  const receipt = (tx?: string) => { if (tx) say(`  ${limits.chain.explorer}/tx/${tx}`); };
  try {
    let coin = choices.coin;
    if (!coin) {
      say("Looking for the most lopsided market");
      const { data, transaction } = await buy("/v1/data/markets?sort=openInterest&limit=30");
      receipt(transaction);
      coin = data.markets.toSorted((a: any, b: any) => Math.abs(b.fundingAnnualPct) - Math.abs(a.fundingAnnualPct))[0].coin as string;
      say(`Picked ${coin}`);
    }

    const analysis = await buy(`/v1/analysis?${new URLSearchParams({ coin })}`);
    receipt(analysis.transaction);
    const a = analysis.data;
    say(`${a.coin}: trend ${a.trend}, funding ${a.fundingAnnualPct}% a year paid by ${a.fundingPaidBy}, volatility ${a.volatilityAnnualPct}%`);
    for (const n of a.notes) say(`  ${n}`);

    // With no side given, check the side that receives funding.
    const side = choices.side ?? (a.fundingPaidBy === "longs" ? "short" : "long");
    const check = await buy(`/v1/tools/position-check?${new URLSearchParams({ coin, side, leverage: choices.leverage, margin: choices.margin })}`);
    receipt(check.transaction);
    const c = check.data;
    say(`${c.side} ${c.leverage}x with $${c.marginUsd}: liquidation near ${c.liquidationPrice ?? "none"} (${c.distanceToLiquidationPct ?? "-"}% away), funding ${c.fundingDirection} $${Math.abs(c.fundingPerDayUsd)} a day`);
    say("This agent buys information only. It cannot place trades.");
    return 0;
  } catch (e) {
    say(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    say(`Booked today: ${unitsToUsd(spentToday(limits.ledgerFile))} of ${unitsToUsd(limits.maxPerDay)}`);
  }
}
