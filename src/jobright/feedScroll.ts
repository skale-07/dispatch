import type { Page } from "playwright";
import { jitterMs } from "../browser/humanPace.js";

/** Attempt cap on feed scrolling (#179): each scroll costs ~1.5 s. */
export const MAX_FEED_SCROLLS = 6;

/**
 * Scroll the recommend feed one step so it lazy-loads more cards.
 *
 * The feed lives in an overflow container, not the window: a read-only
 * probe (2026-09-08) showed window scroll and mouse wheel load nothing,
 * while scrolling the tallest scrollable element to its bottom loaded more
 * cards (7 → 11).
 */
export async function scrollFeedToLoadMore(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      type El = { scrollHeight: number; clientHeight: number; scrollTop: number };
      const g = globalThis as unknown as {
        document: { querySelectorAll(sel: string): ArrayLike<El>; documentElement: El };
        getComputedStyle(el: El): { overflowY: string };
        scrollTo(x: number, y: number): void;
      };
      const scrollers = Array.from(g.document.querySelectorAll("*")).filter((el) => {
        const s = g.getComputedStyle(el);
        return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 50;
      });
      scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight);
      const target = scrollers[0];
      if (target) target.scrollTop = target.scrollHeight;
      else g.scrollTo(0, g.document.documentElement.scrollHeight);
    })
    .catch(() => undefined);
  // A person pauses a little differently after every scroll (2026-10-19 pacing).
  await page.waitForTimeout(jitterMs(1_200, 3_500));
}
