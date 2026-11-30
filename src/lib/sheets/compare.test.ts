import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSheetComparePlan, compareWorkbooks, SheetCompareError } from "./compare";
import type { Cell, Sheet, Workbook } from "./model";
import { planSteps } from "./order";
import { stepRequests } from "./steps";
import { StubSpreadsheet } from "./stub.testing";
import { differences } from "./expected.testing";
import { buildTimeline, viewAt } from "./timeline";

function sheet(id: number, name: string, cells: Cell[]): Sheet {
  return { id, name, cells, rowCount: 1000, colCount: 26, defaultRowPx: 21, defaultColPx: 100, rowPx: [], colPx: [], merges: [] };
}

function book(...sheets: Sheet[]): Workbook {
  return { name: "Compare", origin: "excel", defaultFont: { family: "Arial", size: 10 }, styles: [{}, { font: { bold: true } }], sheets, warnings: [] };
}

test("sheet compare preserves the prefilled template and writes only changed cells", () => {
  const template = book(
    sheet(0, "Summary", [{ r: 0, c: 0, f: "B1+1", v: 1, s: 1 }, { r: 0, c: 1, v: 0 }, { r: 1, c: 1, v: "Template note" }]),
    sheet(1, "Details", [{ r: 0, c: 0, v: "Actual" }]),
  );
  const completed = book(
    sheet(7, "Details", [{ r: 0, c: 0, v: "Actual", note: "Check" }, { r: 0, c: 1, v: 5 }]),
    sheet(8, "Summary", [{ r: 0, c: 0, f: "B1+1", v: 6 }, { r: 0, c: 1, v: 5 }]),
    sheet(0, "Forecast", [{ r: 0, c: 0, f: "Summary!B1*2" }]),
  );
  const compare = compareWorkbooks(template, completed);
  assert.deepEqual(compare.workbook.sheets.map((s) => [s.name, s.id]), [["Summary", 0], ["Details", 1], ["Forecast", 2]]);
  assert.deepEqual([compare.addedCells, compare.changedCells, compare.retainedCells], [2, 1, 1]);
  const timeline = buildTimeline(compare.workbook, compare.steps, compare.baseline);
  const initial = viewAt(compare.workbook, timeline, 0, 0);
  const firstValue = compare.steps.findIndex((step) => (step.k === "type" || step.k === "paste" && !step.notesOnly) && step.s === 0);
  assert.equal(initial.exists, true);
  assert.equal(initial.typed(1), true);
  assert.equal(initial.cellAt(1).v, 0);
  assert.equal(initial.styleOf(0)?.font?.bold, true);
  assert.ok(firstValue >= 0);
  assert.equal(viewAt(compare.workbook, timeline, firstValue + 1, 0).cellAt(1).v, 5);

  const sheetState = new StubSpreadsheet();
  for (const step of planSteps(template).steps) sheetState.batchUpdate(stepRequests(template, step, sheetState.existing()));
  for (const step of compare.steps) sheetState.batchUpdate(stepRequests(compare.workbook, step, sheetState.existing()));
  const edited = compare.steps.flatMap((step) => {
    if (step.k !== "type" && (step.k !== "paste" || step.notesOnly)) return [];
    return step.cells.map((i) => [step.s, compare.workbook.sheets[step.s].cells[i].c]);
  });
  assert.deepEqual(edited, [[0, 1], [1, 1], [2, 0]]);
  assert.deepEqual(differences(compare.workbook, sheetState), []);
});

test("section pauses are seeded, include tab transitions, and count toward total time", () => {
  const make = (filled: boolean) => book(...Array.from({ length: 6 }, (_, n) => sheet(n, `Tab ${n}`, filled ? [{ r: 0, c: 0, v: n }] : [])));
  const comparison = compareWorkbooks(make(false), make(true));
  const options = { seed: 12345, targetMinutes: 194, autoBreaks: true };
  const plan = buildSheetComparePlan(comparison, options);
  assert.deepEqual(plan, buildSheetComparePlan(comparison, options));
  assert.equal(plan.totalMs, 194 * 60_000);
  assert.deepEqual(plan.breaks.map((b) => b.section), [1, 2, 3, 4, 5]);
  assert.ok(plan.breaks.every((b) => b.minutes >= 5 && b.minutes <= 20));
  assert.ok(new Set(plan.breaks.map((b) => b.minutes)).size > 1);
  assert.deepEqual(plan.actions.flatMap((a) => a.kind === "pause" ? [a.breakIndex] : []), [0, 1, 2, 3, 4]);
  const manual = buildSheetComparePlan(comparison, { ...options, autoBreaks: false, breaks: [{ section: 3, minutes: 6 }] });
  assert.deepEqual(manual.breaks, [{ section: 3, minutes: 6 }]);
  assert.deepEqual(manual.actions.flatMap((a) => a.kind === "pause" ? [a.delayMs] : []), [360_000]);
  assert.equal(manual.totalMs, 194 * 60_000);
});

test("layout differences are reported before planning edits against an existing tab", () => {
  const base = sheet(0, "Summary", [{ r: 0, c: 0, v: "Original" }]);
  const different = { ...base, merges: [[0, 0, 0, 1] as [number, number, number, number]] };
  assert.throws(() => compareWorkbooks(book(base), book(different)), SheetCompareError);
});
