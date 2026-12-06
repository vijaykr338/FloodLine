// @vitest-environment jsdom
/**
 * `GaugeRankingPanel` component tests (task 6.4): pointer and keyboard activation call the one
 * selection callback with the gauge id, focus moves between row buttons, and selection and staleness
 * are stated in words and ARIA state, not by color.
 *
 * Requirements 9.2, 9.5-9.6, 10.3-10.5, 10.8-10.9.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { GaugeRankingRow } from "../../src/analysis/gaugeRanking";
import { GaugeRankingPanel, formatGaugeImpact, formatIntersectionId } from "../../src/features/gauges/GaugeRankingPanel";

afterEach(cleanup);

const row = (rank: number, hwm_id: number, overrides: Partial<GaugeRankingRow> = {}): GaugeRankingRow => ({
  rank,
  hwm_id,
  intersectionId: 1000 + hwm_id,
  affected_count: 1,
  floodedRoadLengthM: 2000 - rank * 100,
  floodedRoadCount: 4 - rank,
  linkedIntersectionHwmCount: 1,
  impactKey: [2000 - rank * 100, 4 - rank, 1, -hwm_id],
  ...overrides,
});

const rows = [row(1, 31), row(2, 32), row(3, 33, { floodedRoadLengthM: 0, floodedRoadCount: 0 })];
const button = (id: number): HTMLButtonElement => screen.getByRole("button", { name: `Select gauge ${id}` });

describe("GaugeRankingPanel selection", () => {
  it("calls the selection callback with the gauge id on a pointer click", () => {
    const onSelectGauge = vi.fn();
    render(<GaugeRankingPanel rows={rows} onSelectGauge={onSelectGauge} />);
    fireEvent.click(button(32));
    fireEvent.click(button(31));
    expect(onSelectGauge.mock.calls).toEqual([[32], [31]]);
  });

  it("lets Enter and Space reach the native button, whose activation calls the same callback", () => {
    const onSelectGauge = vi.fn();
    render(<GaugeRankingPanel rows={rows} onSelectGauge={onSelectGauge} />);
    const target = button(33);
    // A real `<button type="button">` is activated by Enter and Space in a browser (jsdom does not
    // synthesize that click). The panel must not cancel those keys, or the activation would be lost.
    expect(target.tagName).toBe("BUTTON");
    expect(target.getAttribute("type")).toBe("button");
    expect(target.disabled).toBe(false);
    expect(fireEvent.keyDown(target, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(target, { key: " " })).toBe(true);
    expect(fireEvent.keyUp(target, { key: " " })).toBe(true);
    fireEvent.click(target); // the browser's activation of the keys above
    expect(onSelectGauge).toHaveBeenCalledExactlyOnceWith(33);
  });

  it("does nothing without a handler", () => {
    render(<GaugeRankingPanel rows={rows} />);
    expect(() => fireEvent.click(button(31))).not.toThrow();
  });

  it("keeps the accessible name and carries the selected state in aria-pressed, a star, a row flag, and text", () => {
    const view = render(<GaugeRankingPanel rows={rows} selectedHwmId={null} />);
    expect(button(32).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("gauge-row-32").getAttribute("data-selected")).toBe("false");
    expect(screen.getByTestId("gauge-row-32").textContent).not.toContain("\u2605");

    view.rerender(<GaugeRankingPanel rows={rows} selectedHwmId={32} />);
    expect(button(32).getAttribute("aria-pressed")).toBe("true"); // same name as before
    expect(button(31).getAttribute("aria-pressed")).toBe("false");
    const selectedRow = screen.getByTestId("gauge-row-32");
    expect(selectedRow.getAttribute("data-selected")).toBe("true");
    expect(selectedRow.className).toContain("gauge-row--selected");
    expect(selectedRow.querySelector(".gauge-row__selected-mark")?.getAttribute("aria-hidden")).toBe("true");
    const hint = document.getElementById(button(32).getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toContain("Rank 2.");
    expect(hint?.textContent).toContain("Selected.");
    expect(document.getElementById(button(31).getAttribute("aria-describedby") ?? "")?.textContent).not.toContain("Selected.");
  });
});

describe("GaugeRankingPanel keyboard navigation", () => {
  const pressed = (target: HTMLElement, init: KeyboardEventInit): boolean => fireEvent.keyDown(target, init);

  it("moves focus with the arrow keys, Home, and End, and stops at the ends", () => {
    render(<GaugeRankingPanel rows={rows} />);
    button(31).focus();
    expect(pressed(document.activeElement as HTMLElement, { key: "ArrowDown" })).toBe(false); // handled: default prevented
    expect(document.activeElement).toBe(button(32));
    pressed(button(32), { key: "ArrowDown" });
    pressed(button(33), { key: "ArrowDown" });
    expect(document.activeElement).toBe(button(33));
    pressed(button(33), { key: "ArrowUp" });
    expect(document.activeElement).toBe(button(32));
    pressed(button(32), { key: "Home" });
    expect(document.activeElement).toBe(button(31));
    pressed(button(31), { key: "ArrowUp" });
    expect(document.activeElement).toBe(button(31));
    pressed(button(31), { key: "End" });
    expect(document.activeElement).toBe(button(33));
  });

  it("ignores modified arrows and unrelated keys, leaving the browser default alone", () => {
    render(<GaugeRankingPanel rows={rows} />);
    button(31).focus();
    expect(pressed(button(31), { key: "ArrowDown", ctrlKey: true })).toBe(true);
    expect(pressed(button(31), { key: "ArrowDown", altKey: true })).toBe(true);
    expect(pressed(button(31), { key: "ArrowDown", metaKey: true })).toBe(true);
    expect(pressed(button(31), { key: "a" })).toBe(true);
    expect(document.activeElement).toBe(button(31));
  });

  it("makes the scroll region focusable and names it, with every gauge reachable in rank order", () => {
    render(<GaugeRankingPanel rows={[rows[2] as GaugeRankingRow, rows[0] as GaugeRankingRow, rows[1] as GaugeRankingRow]} />);
    const region = screen.getByTestId("gauge-ranking");
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.getAttribute("role")).toBe("region");
    expect(region.getAttribute("aria-label")).toBe("Gauge ranking table, scrollable");
    expect(within(region).getAllByRole("button").map((item) => item.textContent)).toEqual(["31", "32", "33"]);
  });
});

describe("GaugeRankingPanel status text", () => {
  it("states the count and how many gauges sever roads, or how to get an impact ranking", () => {
    const view = render(<GaugeRankingPanel rows={rows} />);
    expect(screen.getByTestId("gauge-ranking-count").textContent).toBe("3 gauges, 2 with severed roads. Highest disruption first.");
    view.rerender(<GaugeRankingPanel rows={[row(1, 31, { floodedRoadLengthM: 0, floodedRoadCount: 0 })]} />);
    expect(screen.getByTestId("gauge-ranking-count").textContent).toContain("Choose a flood scenario to rank by impact.");
  });

  it("says when the ranking is out of date and when there is none, without hiding the rows", () => {
    const view = render(<GaugeRankingPanel rows={rows} stale />);
    expect(screen.getByTestId("gauge-ranking-stale").textContent).toContain("Out of date:");
    expect(screen.getAllByRole("button")).toHaveLength(3);
    view.rerender(<GaugeRankingPanel rows={[]} />);
    expect(screen.getByTestId("gauge-ranking-empty").textContent).toBe("No gauge ranking is available yet.");
    expect(screen.queryByTestId("gauge-ranking")).toBeNull();
  });

  it("gives screen readers the full intersection id and shortens a long one visually", () => {
    render(<GaugeRankingPanel rows={[row(1, 31, { intersectionId: 169650002123 })]} />);
    const cell = screen.getByTestId("gauge-row-31").querySelector(".gauge-row__intersection") as HTMLElement;
    expect(cell.querySelector(".sr-only")?.textContent).toBe("Intersection 169650002123");
    expect(cell.querySelector("[aria-hidden]")?.textContent).toBe("\u20260002123");
    expect(cell.getAttribute("title")).toBe("Intersection 169650002123");
    expect(formatIntersectionId(12345678)).toBe("12345678");
    expect(formatGaugeImpact({ floodedRoadLengthM: 850, floodedRoadCount: 1 })).toMatchObject({ edges: "1 edge", none: false });
    expect(formatGaugeImpact({ floodedRoadLengthM: 0, floodedRoadCount: 0 })).toMatchObject({ length: "No impact", none: true });
  });
});
