import { createRng, randomSeed } from "../prng";
import { cellKey, hasContent, type Cell, type CellStyle, type Sheet, type Workbook } from "./model";
import { coverRects, planSteps, type PlanSection, type StepPlan } from "./order";
import { buildSheetPlan, MAX_SHEET_BREAKS, type SheetBreak, type SheetPlan, type SheetPlanOptions } from "./plan";
import { ASPECTS, aspectKey, hasAspect, type Aspect, type Step } from "./steps";
import { MAX_CELLS, MAX_SHEETS } from "./xlsx";

export interface SheetComparison extends StepPlan {
  baseline: Workbook;
  workbook: Workbook;
  addedCells: number;
  changedCells: number;
  retainedCells: number;
}

export class SheetCompareError extends Error {}

const MAX_BATCH_CELLS = 256;
const MAX_GRID_CELLS = 10_000_000;
const CELL_OR_GRID_FIELDS = new Set(["id", "name", "cells", "rowCount", "colCount"]);

function keyOf(value: unknown): string {
  if (value == null || typeof value !== "object") return JSON.stringify(value) ?? "";
  if (Array.isArray(value)) return "[" + value.map(keyOf).join(",") + "]";
  const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + keyOf(v)).join(",") + "}";
}

const equal = (a: unknown, b: unknown): boolean => a === b || keyOf(a) === keyOf(b);

/** Formulas keep their cached result for the preview, but compare by entered formula alone. */
function sameEntry(a: Cell, b: Cell): boolean {
  if (a.f != null || b.f != null) return a.f === b.f;
  if (a.e != null || b.e != null) return a.e === b.e;
  return a.v === b.v;
}

interface CellEdit {
  index: number;
  value?: true;
  note?: true;
  runs?: "write" | "clear";
  style?: { before: number; after: number };
}

function inheritedStyle(sheet: Sheet, styles: CellStyle[], cell: Cell, aspect: Aspect, baseSize: number): number {
  const lastMatching = (runs: Sheet["rowStyles"], index: number): number | undefined => {
    if (!runs) return undefined;
    for (let i = runs.length - 1; i >= 0; i--) {
      const [from, to, style] = runs[i];
      if (index >= from && index <= to && hasAspect(styles[style], aspect)) return style;
    }
  };
  return lastMatching(sheet.rowStyles, cell.r) ?? lastMatching(sheet.colStyles, cell.c) ?? (aspect === "size" ? baseSize : 0);
}

function addEdits(s: number, sheet: Sheet, styles: CellStyle[], baseSize: number, edits: CellEdit[], steps: Step[], sections: PlanSection[], start: number): void {
  let lo = 0;
  let titleIndex = 0;
  while (lo < edits.length) {
    let hi = lo + 1;
    while (hi < edits.length && sheet.cells[edits[hi].index].r <= sheet.cells[edits[hi - 1].index].r + 3) hi++;
    const current = edits.slice(lo, hi);
    const at = lo === 0 ? start : steps.length;
    const rows: [number, number] = [sheet.cells[edits[lo].index].r, sheet.cells[edits[hi - 1].index].r];
    while (titleIndex < sheet.cells.length && sheet.cells[titleIndex].r < rows[0]) titleIndex++;
    let title = "";
    for (let i = titleIndex; i < sheet.cells.length && sheet.cells[i].r <= rows[1]; i++) {
      const cell = sheet.cells[i];
      if (typeof cell.v !== "string" || cell.f != null || cell.v.trim().length <= 2) continue;
      title = cell.v.trim().slice(0, 60);
      break;
    }
    const appendBatches = (indexes: number[], notesOnly = false) => {
      for (let i = 0; i < indexes.length; i += MAX_BATCH_CELLS) {
        const cells = indexes.slice(i, i + MAX_BATCH_CELLS);
        steps.push(notesOnly ? { k: "paste", s, cells, notesOnly: true } : cells.length === 1 ? { k: "type", s, cells } : { k: "paste", s, cells });
      }
    };
    appendBatches(current.filter((e) => e.value).map((e) => e.index));
    appendBatches(current.filter((e) => e.note && !e.value).map((e) => e.index), true);
    const formatting = new Map<Aspect, Map<string, { index: number; cells: Cell[] }>>();
    for (const edit of current) {
      if (!edit.style) continue;
      const { before, after } = edit.style;
      const cell = sheet.cells[edit.index];
      for (const a of ASPECTS) {
        const beforeKey = aspectKey(styles[before], a);
        const afterKey = aspectKey(styles[after], a);
        if (beforeKey === afterKey) continue;
        const inherited = !beforeKey || !afterKey ? inheritedStyle(sheet, styles, cell, a, baseSize) : 0;
        const v = afterKey ? after : inherited;
        const key = aspectKey(styles[v], a);
        if (key === (beforeKey || aspectKey(styles[inherited], a))) continue;
        const groups = formatting.get(a) ?? new Map<string, { index: number; cells: Cell[] }>();
        formatting.set(a, groups);
        const group = groups.get(key) ?? { index: v, cells: [] };
        groups.set(key, group);
        group.cells.push(cell);
      }
    }
    for (const [a, groups] of formatting) {
      for (const { index, cells } of groups.values()) {
        const rects = coverRects(cells);
        for (let i = 0; i < rects.length; i += MAX_BATCH_CELLS) {
          steps.push({ k: "fmt", s, a, v: index, rects: rects.slice(i, i + MAX_BATCH_CELLS), ...(!hasAspect(styles[index], a) ? { clear: true } : {}) });
        }
      }
    }
    for (const e of current) if (e.runs) steps.push({ k: "runs", s, cell: e.index, ...(e.runs === "clear" ? { clear: true } : {}) });
    if (steps.length > at) sections.push({ at, sheet: s, rows, title });
    lo = hi;
  }
}

function sheetLayout(sheet: Sheet): Record<string, unknown> {
  return Object.fromEntries(Object.entries(sheet).filter(([key]) => !CELL_OR_GRID_FIELDS.has(key)));
}

/** Compare corresponding cell addresses in tabs with the same name. Unrelated template cells are retained. */
export function compareWorkbooks(template: Workbook, completed: Workbook): SheetComparison {
  if (!equal(template.defaultFont, completed.defaultFont) || !equal(template.theme, completed.theme)) {
    throw new SheetCompareError("The workbooks use different default fonts or themes. Use a completed copy of the template.");
  }
  const styles = template.styles.slice();
  const styleByKey = new Map(styles.map((value, i) => [keyOf(value), i]));
  const styleIndex = (style: CellStyle): number => {
    const key = keyOf(style);
    const found = styleByKey.get(key);
    if (found != null) return found;
    const index = styles.length;
    styles.push(style);
    styleByKey.set(key, index);
    return index;
  };
  const translatedStyle = completed.styles.map(styleIndex);
  const baseSize = template.defaultFont.size === 10 ? 0 : styleIndex({ font: { size: template.defaultFont.size } });
  const sheets = template.sheets.slice();
  const sheetByName = new Map(sheets.map((s, i) => [s.name.toLowerCase(), i]));
  const ids = new Set(sheets.map((s) => s.id));
  let nextId = 1;
  const sheetMap = completed.sheets.map((sheet) => {
    const found = sheetByName.get(sheet.name.toLowerCase());
    if (found != null) return found;
    while (ids.has(nextId)) nextId++;
    const index = sheets.length;
    ids.add(nextId);
    sheetByName.set(sheet.name.toLowerCase(), index);
    sheets.push({ ...sheet, id: nextId });
    return index;
  });
  if (sheets.length > MAX_SHEETS) throw new SheetCompareError("The combined workbooks have too many tabs.");

  const names = [...(template.names ?? [])];
  const namesByTitle = new Map(names.map((n) => [n.name.toLowerCase(), n]));
  const addedNames: Step[] = [];
  for (const name of completed.names ?? []) {
    const mapped = { ...name, sheet: sheetMap[name.sheet] };
    const prior = namesByTitle.get(name.name.toLowerCase());
    if (prior) {
      if (prior.sheet !== mapped.sheet || !equal(prior.rect, mapped.rect)) throw new SheetCompareError("A named range points to different cells in the two workbooks.");
    } else {
      addedNames.push({ k: "name", i: names.length });
      names.push(mapped);
      namesByTitle.set(name.name.toLowerCase(), mapped);
    }
  }

  const edits = sheets.map((): CellEdit[] => []);
  const resized = new Set<number>();
  let addedCells = 0;
  let changedCells = 0;
  let retainedCells = 0;

  completed.sheets.forEach((source, right) => {
    const index = sheetMap[right];
    const old = template.sheets[index];
    const remapRuns = (runs: Sheet["rowStyles"]) => runs?.map(([from, to, style]): [number, number, number] => [from, to, translatedStyle[style]]);
    const sheet: Sheet = {
      ...source,
      id: sheets[index].id,
      name: sheets[index].name,
      rowCount: Math.max(old?.rowCount ?? 0, source.rowCount),
      colCount: Math.max(old?.colCount ?? 0, source.colCount),
      ...(source.colStyles ? { colStyles: remapRuns(source.colStyles) } : {}),
      ...(source.rowStyles ? { rowStyles: remapRuns(source.rowStyles) } : {}),
      ...(source.charts ? { charts: source.charts.map((chart) => ({
        ...chart,
        ...(chart.domain ? { domain: { ...chart.domain, sheet: sheetMap[chart.domain.sheet] } } : {}),
        series: chart.series.map((series) => ({ ...series, src: { ...series.src, sheet: sheetMap[series.src.sheet] } })),
      })) } : {}),
      cells: [],
    };
    if (old && !equal(sheetLayout(old), sheetLayout(sheet))) {
      throw new SheetCompareError(`The layout or sheet settings differ on "${old.name}". Compare copies with matching layouts, then sync the cell changes.`);
    }
    if (old && (sheet.rowCount !== old.rowCount || sheet.colCount !== old.colCount)) resized.add(index);
    sheets[index] = sheet;
    const oldCells = old?.cells ?? [];
    let i = 0;
    for (const cell of source.cells) {
      const pos = cellKey(cell.r, cell.c);
      while (i < oldCells.length && cellKey(oldCells[i].r, oldCells[i].c) < pos) {
        const prior = oldCells[i++];
        if (hasContent(prior)) retainedCells++;
        sheet.cells.push(prior);
      }
      const prior = i < oldCells.length && cellKey(oldCells[i].r, oldCells[i].c) === pos ? oldCells[i++] : undefined;
      const hasOld = !!prior && hasContent(prior);
      const hasNew = hasContent(cell);
      if ((cell.spill && hasOld) || (prior?.spill && hasNew)) {
        throw new SheetCompareError(`An array formula overlaps existing cells on "${sheet.name}". Move the overlapping data before syncing.`);
      }
      const valueChanged = hasNew && (!hasOld || !sameEntry(prior!, cell));
      if (valueChanged) {
        if (hasOld) changedCells++;
        else addedCells++;
      } else if (hasOld && !hasNew) retainedCells++;

      const before = prior?.s ?? 0;
      const after = hasOld && !hasNew && cell.s == null ? before : translatedStyle[cell.s ?? 0];
      const note = cell.note ?? prior?.note;
      const result: Cell = {
        ...(hasOld && !hasNew ? prior! : cell),
        s: after || undefined,
        ...(note ? { note } : {}),
      };
      const edit: CellEdit = { index: sheet.cells.length };
      if (valueChanged) edit.value = true;
      if (note !== prior?.note) edit.note = true;
      if (before !== after && !equal(styles[before], styles[after])) edit.style = { before, after };
      if (result.link || result.runs?.length) {
        if (valueChanged || !equal(prior?.runs, result.runs) || prior?.link !== result.link) edit.runs = "write";
      } else if (!valueChanged && (prior?.link || prior?.runs?.length)) edit.runs = "clear";
      sheet.cells.push(result);
      if (edit.value || edit.note || edit.style || edit.runs) edits[index].push(edit);
    }
    for (; i < oldCells.length; i++) {
      const prior = oldCells[i];
      if (hasContent(prior)) retainedCells++;
      sheet.cells.push(prior);
    }
  });
  const matched = new Set(sheetMap);
  template.sheets.forEach((sheet, i) => {
    if (!matched.has(i)) for (const cell of sheet.cells) if (hasContent(cell)) retainedCells++;
  });
  if (sheets.reduce((n, s) => n + s.cells.length, 0) > MAX_CELLS || sheets.reduce((n, s) => n + s.rowCount * s.colCount, 0) > MAX_GRID_CELLS) {
    throw new SheetCompareError("The combined sheets exceed the size limit.");
  }

  const workbook: Workbook = { ...template, styles, sheets, ...(names.length ? { names } : {}), warnings: Array.from(new Set([...template.warnings, ...completed.warnings])) };
  const baseline = { ...template, styles };
  const steps: Step[] = [];
  const sections: PlanSection[] = [];
  const newTabAt = new Map<number, number>();
  const newMetadata = sheets.length === template.sheets.length ? [] : planSteps({
    ...workbook,
    names: [],
    sheets: sheets.map((sheet, s) => s >= template.sheets.length ? { ...sheet, cells: [] } : {
      id: sheet.id, name: sheet.name, cells: [], rowCount: sheet.rowCount, colCount: sheet.colCount, defaultRowPx: 21, defaultColPx: 100, rowPx: [], colPx: [], merges: [],
    }),
  }).steps.filter((step) => "s" in step && step.s >= template.sheets.length);

  // All tabs must exist before we write a formula that refers to a new tab.
  for (const step of newMetadata) {
    if (step.k === "sheet") newTabAt.set(step.s, steps.length);
    if (step.k === "sheet" || step.k === "base" || step.k === "band") steps.push(step);
  }
  steps.push(...addedNames);
  sheets.forEach((sheet, s) => {
    const start = steps.length;
    if (resized.has(s)) steps.push({ k: "sheet", s });
    addEdits(s, sheet, styles, baseSize, edits[s], steps, sections, start);
    if (!edits[s].length && (resized.has(s) || newTabAt.has(s))) {
      const at = resized.has(s) ? start : newTabAt.get(s)!;
      sections.push({ at, sheet: s, rows: [0, 0], title: "" });
    }
  });
  steps.push(...newMetadata.filter((step) => step.k !== "sheet" && step.k !== "base" && step.k !== "band"));
  sections.sort((a, b) => a.at - b.at);
  return { baseline, workbook, steps, sections, addedCells, changedCells, retainedCells };
}

export interface SheetComparePlanOptions extends SheetPlanOptions {
  autoBreaks?: boolean;
}

export function buildSheetComparePlan(comparison: SheetComparison, opts: SheetComparePlanOptions = {}): SheetPlan {
  const seed = opts.seed ?? randomSeed();
  const { workbook, sections } = comparison;
  const natural = buildSheetPlan(workbook, { seed }, comparison);
  let breaks = opts.breaks ?? [];
  if (opts.autoBreaks) {
    const rng = createRng(seed ^ 0x39d2ab7f);
    const slots = sections.flatMap((section, i) => i && section.at > 0 ? [i] : []);
    const transitions = slots.filter((i) => sections[i - 1].sheet !== sections[i].sheet);
    const sameTab = rng.shuffle(slots.filter((i) => sections[i - 1].sheet === sections[i].sheet));
    // Prefer a break at a tab change if there is too little time for every section.
    const available = opts.targetMinutes == null ? slots.length * 20 : Math.max(0, Math.floor(opts.targetMinutes - natural.minMs / 60_000));
    const chosen = [...transitions, ...sameTab].slice(0, Math.min(MAX_SHEET_BREAKS, Math.floor(available / 5))).sort((a, b) => a - b);
    let remaining = available;
    breaks = chosen.map((section, i): SheetBreak => {
      const minutes = rng.int(5, Math.min(20, remaining - (chosen.length - i - 1) * 5));
      remaining -= minutes;
      return { section, minutes };
    });
  }
  return buildSheetPlan(workbook, { ...opts, seed, breaks, spreadExtraTime: true }, comparison);
}
