/*
  Drops the Now Playing cover/canvas selectors that only Spotify 1.3.x needs.

  1.3.x leaves the panel's cover and canvas classes unmapped, so the stylesheet reaches
  them through [data-testid="track-visual-enhancement"] as well. On 1.2.x the mapped
  classes are there and every rule carries a class-based twin, so the test-id copies
  match nothing the twins don't. They are not free, though: most have a bare `div` or
  universal rightmost compound with a :has(), which Blink tries on every element in
  every style recalc, and the panel recalcs thousands of lyric spans whenever its
  scrollbar measures.

  Runs once at boot on 1.2.x; the selector lists are rewritten in place, so rule order
  and specificity are unchanged.
*/

import Platform from "../components/Global/Platform.ts";
import Logger from "./Logger.ts";

const logger = new Logger("NPV Fallbacks");
const FALLBACK = '[data-testid="track-visual-enhancement"]';
const STYLE_ID = "slstyles";

// Top-level commas only: selectors nest commas inside :is(), :has() and :not().
function splitSelectorList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (quote) {
      current += ch;
      if (ch === "\\") current += list[++i] ?? "";
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function trimRules(rules: CSSRuleList, removed: { selectors: number; rules: number }): void {
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSStyleRule) {
      if (!rule.selectorText.includes(FALLBACK)) continue;
      const parts = splitSelectorList(rule.selectorText);
      const keep = parts.filter((part) => !part.includes(FALLBACK));
      if (keep.length === parts.length) continue;
      removed.selectors += parts.length - keep.length;
      if (keep.length) {
        rule.selectorText = keep.join(", ");
      } else {
        const parent = rule.parentRule ?? rule.parentStyleSheet;
        const list = parent && "cssRules" in parent ? Array.from(parent.cssRules) : [];
        const index = list.indexOf(rule);
        if (index >= 0 && parent && "deleteRule" in parent) {
          (parent as CSSStyleSheet | CSSGroupingRule).deleteRule(index);
          removed.rules++;
        }
      }
    } else if ("cssRules" in rule) {
      trimRules((rule as CSSGroupingRule).cssRules, removed);
    }
  }
}

export function trimNpvFallbacks(): void {
  const [major, minor] = Platform.SpotifyVersion;
  if (major !== 1 || minor !== 2) return;
  const sheet = (document.getElementById(STYLE_ID) as HTMLStyleElement | null)?.sheet;
  if (!sheet) return;
  const removed = { selectors: 0, rules: 0 };
  try {
    trimRules(sheet.cssRules, removed);
  } catch (error) {
    logger.warn("Couldn't trim the 1.3.x selectors", error);
    return;
  }
  logger.debug(`Dropped ${removed.selectors} 1.3.x-only selectors (${removed.rules} whole rules)`);
}
