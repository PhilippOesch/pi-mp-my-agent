import { describe, expect, it } from "vitest";
import { Theme } from "@earendil-works/pi-coding-agent";
import { renderCollapsible } from "./collapsible.ts";

const theme = {
  fg: (_color: string, text: string) => text,
} as Theme;

describe("renderCollapsible", () => {
  it("keeps the last N rows when collapsed, with the exact skipped-counter wording", () => {
    const rows = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"];
    const out = renderCollapsible(theme, rows, {
      expanded: false,
      maxCollapsedRows: 3,
    });
    expect(out).toBe("... 4 earlier items\nr5\nr6\nr7\n(Ctrl+O to expand)");
  });

  it("shows all rows without counter or hint when collapsed and under the cap (default hint is skipped)", () => {
    const out = renderCollapsible(theme, ["a", "b"], {
      expanded: false,
      maxCollapsedRows: 5,
    });
    expect(out).toBe("a\nb");
  });

  it("places footer rows after the rows and before the hint", () => {
    const out = renderCollapsible(theme, ["a", "b"], {
      expanded: false,
      maxCollapsedRows: 5,
      footer: ["Total: 1 token"],
      hint: "always",
    });
    expect(out).toBe("a\nb\nTotal: 1 token\n(Ctrl+O to expand)");
  });

  it("hint 'always' shows whenever collapsed, even under the cap", () => {
    const out = renderCollapsible(theme, ["a"], {
      expanded: false,
      maxCollapsedRows: 5,
      hint: "always",
    });
    expect(out).toBe("a\n(Ctrl+O to expand)");
  });

  it("hint 'never' suppresses the hint even when rows were capped", () => {
    const rows = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"];
    const out = renderCollapsible(theme, rows, {
      expanded: false,
      maxCollapsedRows: 3,
      hint: "never",
    });
    expect(out).toBe("... 4 earlier items\nr5\nr6\nr7");
  });

  it("expanded shows all rows and the footer, with no counter and no hint", () => {
    const rows = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"];
    const out = renderCollapsible(theme, rows, {
      expanded: true,
      maxCollapsedRows: 3,
      footer: ["Total: 1 token"],
      hint: "always",
    });
    expect(out).toBe("r1\nr2\nr3\nr4\nr5\nr6\nr7\nTotal: 1 token");
  });

  it("never counts footer rows against the cap", () => {
    const rows = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"];
    const out = renderCollapsible(theme, rows, {
      expanded: false,
      maxCollapsedRows: 3,
      footer: ["Total: 1 token"],
      hint: "never",
    });
    expect(out).toBe("... 4 earlier items\nr5\nr6\nr7\nTotal: 1 token");
  });

  it("joins multi-line rows without mangling their inner newlines", () => {
    const out = renderCollapsible(theme, ["l1\nl2", "b"], {
      expanded: false,
      maxCollapsedRows: 5,
      hint: "never",
    });
    expect(out).toBe("l1\nl2\nb");
  });

  it("trimEnds the row part like the previous inline rendering did", () => {
    const out = renderCollapsible(theme, ["a  ", "b  "], {
      expanded: false,
      maxCollapsedRows: 5,
      hint: "never",
    });
    expect(out).toBe("a  \nb");
  });
});
