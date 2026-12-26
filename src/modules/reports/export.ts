import ExcelJS from 'exceljs';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import type { ISettings } from '../../models/index.js';
import { Image } from '../../models/index.js';
import type { BaseUnit, MovementType, PackageType } from '../../models/constants.js';
import { COLUMN_LABELS, MISC, MOVEMENT_LABELS, PACKAGE_LABELS, REPORT_TITLES, STATUS_LABELS, UNIT_LABELS, type Lang } from './labels.js';
import type { Column, KeyFigure, ReportDefinition, ReportId, ReportQuery } from './registry.js';
import { reportCursor, reportTotals, type Row } from './service.js';

export const PDF_MAX_ROWS = 5_000;
export const XLSX_MAX_ROWS = 100_000;
interface ExportInput { id: ReportId; def: ReportDefinition; columns: Column[]; query: ReportQuery; settings: ISettings; lang: Lang; userName: string; sort?: string | undefined; order?: 'asc' | 'desc' | undefined }

const COLORS = { green: '#153D35', gold: '#C59B52', ivory: '#F5F3EB', charcoal: '#202A30', line: '#D9D6CA', grey: '#66706F' };
// Built-in PDF fonts are WinAnsi: replace the characters they lack (thin spaces from fr formatting, minus sign).
const clean = (s: string) => s.replace(/[\u202f\u2009]/g, '\u00a0').replace(/\u2212/g, '-').replace(/[^\n\u0020-\u00ff\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac\u0152\u0153]/g, '?');

export function formatters(lang: Lang, tz: string) {
  const loc = lang === 'fr' ? 'fr-FR' : 'en-GB';
  const n0 = new Intl.NumberFormat(loc, { maximumFractionDigits: 0 });
  const n1 = new Intl.NumberFormat(loc, { maximumFractionDigits: 1 });
  const n2 = new Intl.NumberFormat(loc, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dt = new Intl.DateTimeFormat(loc, { timeZone: tz, dateStyle: 'short', timeStyle: 'short' });
  const packages = (r: Row): string => {
    const upp = Number(r.unitsPerPackage ?? 1); const stock = Number(r.stock ?? 0);
    if (!r.packageType || upp < 2) return '';
    const label = PACKAGE_LABELS[r.packageType as PackageType][lang]; const full = Math.floor(stock / upp); const rest = stock % upp;
    return `${n0.format(full)} ${label}${full > 1 && label !== 'box' ? 's' : full > 1 ? 'es' : ''}${rest ? ` + ${n0.format(rest)}` : ''}`;
  };
  const value = (type: Column['type'], v: unknown, row: Row = {}): string => {
    if (type === 'packages') return packages(row);
    if (v === null || v === undefined || v === '') return type === 'text' ? '' : '–';
    switch (type) {
      case 'qty': case 'int': return n0.format(Number(v));
      case 'decimal': return n1.format(Number(v));
      case 'percent': return `${n1.format(Number(v))} %`;
      case 'money': return n2.format(Number(v) / 100);
      case 'datetime': return dt.format(new Date(v as string | Date));
      case 'movement': return MOVEMENT_LABELS[v as MovementType]?.[lang] ?? String(v);
      case 'unit': return UNIT_LABELS[v as BaseUnit]?.[lang] ?? String(v);
      case 'status': return STATUS_LABELS[String(v)]?.[lang] ?? String(v);
      default: return String(v);
    }
  };
  return { value, dt };
}
const day = (d: string, lang: Lang) => (lang === 'fr' ? d.split('-').reverse().join('/') : d);
function heading(i: ExportInput) {
  const p = i.query.period;
  const scope = i.def.scope === 'period' ? `${MISC.period[i.lang]} : ${day(p.from, i.lang)} – ${day(p.to, i.lang)}` : i.def.scope === 'snapshot' ? `${MISC.asOf[i.lang]} ${day(p.to, i.lang)}` : '';
  return { title: REPORT_TITLES[i.id][i.lang], scope, generated: `${MISC.generated[i.lang]} ${formatters(i.lang, i.settings.timezone).dt.format(new Date())} ${MISC.by[i.lang]} ${i.userName}` };
}
const isRight = (c: Column) => ['qty', 'int', 'decimal', 'money', 'percent'].includes(c.type);

export async function exportXlsx(i: ExportInput, res: Response): Promise<void> {
  const [totals, info] = await Promise.all([reportTotals(i.def, i.columns, i.query, i.settings), i.def.figures?.(i.query)]);
  const f = formatters(i.lang, i.settings.timezone); const h = heading(i);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="mitwaba-${i.id}-${i.query.period.to}.xlsx"` });
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true, useSharedStrings: false });
  const headerRow = 5 + (info ? 1 + info.figures.length : 0) + 1;
  const ws = wb.addWorksheet(h.title.slice(0, 31).replace(/[\\/?*[\]:]/g, ' '), { views: [{ state: 'frozen', ySplit: headerRow }], pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
  ws.columns = i.columns.map((c) => ({ width: Math.max(10, (c.width ?? 2) * 8) }));
  const put = (cells: ExcelJS.CellValue[], style?: (r: ExcelJS.Row) => void) => { const r = ws.addRow(cells); style?.(r); r.commit(); };
  put([i.settings.businessName], (r) => { r.font = { bold: true, size: 16, color: { argb: 'FF153D35' } }; });
  put([[i.settings.address, i.settings.phone, i.settings.email].filter(Boolean).join(' · ')]);
  put([h.title], (r) => { r.font = { bold: true, size: 13 }; });
  put([[h.scope, info?.subtitle].filter(Boolean).join(' · ')]);
  put([h.generated], (r) => { r.font = { italic: true, color: { argb: 'FF66706F' } }; });
  if (info) { for (const k of info.figures) put([COLUMN_LABELS[k.key][i.lang], typeof k.value === 'number' ? (k.type === 'percent' ? Math.round(k.value * 10) / 10 : k.value) : (k.value ?? '–')]); put([]); }
  put([]);
  put(i.columns.map((c) => COLUMN_LABELS[c.key][i.lang]), (r) => r.eachCell((cell) => { cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153D35' } }; }));
  const formats: Partial<Record<Column['type'], string>> = { qty: '#,##0', int: '#,##0', decimal: '#,##0.0', money: '#,##0.00' };
  const cellValue = (c: Column, row: Row): ExcelJS.CellValue => { const v = row[c.key]; if (typeof v === 'number') return c.type === 'money' ? v / 100 : v; return f.value(c.type, v, row).replace(/^–$/, ''); };
  for await (const row of reportCursor(i.def, i.columns, i.query, i.settings, XLSX_MAX_ROWS, i.sort, i.order)) {
    put(i.columns.map((c) => cellValue(c, row)), (r) => i.columns.forEach((c, n) => { const nf = formats[c.type]; if (nf) r.getCell(n + 1).numFmt = nf; }));
  }
  for (const t of [...totals.byUnit, ...totals.byCurrency] as Row[]) {
    put(i.columns.map((c, n) => (n === 0 ? MISC.total[i.lang] : c.key === 'unit' && t.baseUnit ? f.value('unit', t.baseUnit) : c.key === 'currency' && t.currency ? t.currency : typeof t[c.key] === 'number' ? (c.type === 'money' ? Number(t[c.key]) / 100 : Number(t[c.key])) : null)),
      (r) => { r.font = { bold: true }; i.columns.forEach((c, n) => { const nf = formats[c.type]; if (nf) r.getCell(n + 1).numFmt = nf; }); });
  }
  ws.commit();
  await wb.commit();
}

export async function exportPdf(i: ExportInput, res: Response): Promise<void> {
  const [totals, info, logo] = await Promise.all([reportTotals(i.def, i.columns, i.query, i.settings), i.def.figures?.(i.query), i.settings.logoKey ? Image.findOne({ key: i.settings.logoKey, contentType: { $in: ['image/png', 'image/jpeg'] } }) : null]);
  const f = formatters(i.lang, i.settings.timezone); const h = heading(i); const M = 36;
  const doc = new PDFDocument({ size: 'A4', layout: i.columns.length > 7 ? 'landscape' : 'portrait', margin: M, bufferPages: true, info: { Title: h.title, Author: i.settings.businessName } });
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="mitwaba-${i.id}-${i.query.period.to}.pdf"` });
  const done = new Promise<void>((resolve, reject) => { res.on('finish', resolve); res.on('close', resolve); doc.on('error', reject); });
  doc.pipe(res);
  const W = doc.page.width - 2 * M; const bottom = () => doc.page.height - M - 22;
  const total = i.columns.reduce((a, c) => a + (c.width ?? 2), 0);
  const widths = i.columns.map((c) => ((c.width ?? 2) / total) * W);
  const line = (s: string, x: number, y: number, o: PDFKit.Mixins.TextOptions = {}) => doc.text(clean(s), x, y, { lineBreak: false, ...o });

  let x = M;
  if (logo) { try { doc.image(logo.data, M, M, { fit: [44, 44] }); x += 54; } catch { /* unreadable logo: print without it */ } }
  doc.font('Helvetica-Bold').fontSize(16).fillColor(COLORS.green); line(i.settings.businessName, x, M);
  doc.font('Helvetica').fontSize(8.5).fillColor(COLORS.grey); line([i.settings.address, i.settings.phone, i.settings.email].filter(Boolean).join(' · '), x, M + 20);
  doc.fontSize(8.5); line(h.generated, M, M + 2, { width: W, align: 'right' });
  doc.moveTo(M, M + 50).lineTo(M + W, M + 50).lineWidth(1.5).strokeColor(COLORS.gold).stroke();
  doc.font('Helvetica-Bold').fontSize(14).fillColor(COLORS.charcoal); line(h.title, M, M + 62);
  doc.font('Helvetica').fontSize(9.5).fillColor(COLORS.grey); line([info?.subtitle, h.scope].filter(Boolean).join('   ·   '), M, M + 81);
  let y = M + 104;
  if (info) {
    const w = W / info.figures.length;
    info.figures.forEach((k: KeyFigure, n) => {
      doc.roundedRect(M + n * w, y, w - 6, 40, 4).fillColor(COLORS.ivory).fill();
      doc.font('Helvetica').fontSize(7.5).fillColor(COLORS.grey); line(COLUMN_LABELS[k.key][i.lang], M + n * w + 8, y + 7, { width: w - 20, ellipsis: true, height: 9 });
      doc.font('Helvetica-Bold').fontSize(12).fillColor(COLORS.charcoal); line(f.value(k.type, k.value), M + n * w + 8, y + 20);
    });
    y += 54;
  }
  const head = () => {
    doc.rect(M, y, W, 20).fillColor(COLORS.green).fill(); doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#FFFFFF'); let cx = M;
    i.columns.forEach((c, n) => { const w = widths[n] ?? 0; line(COLUMN_LABELS[c.key][i.lang], cx + 4, y + 6.5, { width: w - 8, height: 9, ellipsis: true, align: isRight(c) ? 'right' : 'left' }); cx += w; });
    y += 20; doc.font('Helvetica').fontSize(8).fillColor(COLORS.charcoal);
  };
  const newPage = () => { doc.addPage(); y = M; head(); };
  head();
  let count = 0;
  for await (const row of reportCursor(i.def, i.columns, i.query, i.settings, PDF_MAX_ROWS, i.sort, i.order)) {
    const cells = i.columns.map((c) => clean(f.value(c.type, row[c.key], row)));
    const height = Math.min(48, Math.max(...cells.map((s, n) => doc.heightOfString(s || ' ', { width: (widths[n] ?? 0) - 8 })))) + 7;
    if (y + height > bottom()) newPage();
    if (count % 2) { doc.rect(M, y, W, height).fillColor('#FAF9F4').fill(); doc.fillColor(COLORS.charcoal); }
    let cx = M;
    cells.forEach((s, n) => { const w = widths[n] ?? 0; const c = i.columns[n] as Column; doc.text(s, cx + 4, y + 4, { width: w - 8, height: height - 4, ellipsis: true, align: isRight(c) ? 'right' : 'left' }); cx += w; });
    y += height; count++;
  }
  if (!count) { doc.fillColor(COLORS.grey); line(MISC.empty[i.lang], M + 4, y + 10); y += 28; }
  for (const t of [...totals.byUnit, ...totals.byCurrency] as Row[]) {
    if (!count) break;
    if (y + 18 > bottom()) newPage();
    doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.7).strokeColor(COLORS.green).stroke(); doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.charcoal); let cx = M;
    i.columns.forEach((c, n) => { const w = widths[n] ?? 0; const s = n === 0 ? `${MISC.total[i.lang]} (${t.baseUnit ? f.value('unit', t.baseUnit) : t.currency})` : typeof t[c.key] === 'number' ? f.value(c.type, t[c.key]) : ''; if (s) line(s, cx + 4, y + 5, { width: w - 8, align: isRight(c) ? 'right' : 'left' }); cx += w; });
    y += 18;
  }
  if (totals.count > PDF_MAX_ROWS) { if (y + 18 > bottom()) newPage(); doc.font('Helvetica-Oblique').fontSize(8).fillColor(COLORS.grey); line(MISC.truncated[i.lang], M, y + 6); }
  const pages = doc.bufferedPageRange();
  for (let n = 0; n < pages.count; n++) {
    doc.switchToPage(n); doc.page.margins.bottom = 0; doc.font('Helvetica').fontSize(7.5).fillColor(COLORS.grey); const fy = doc.page.height - M - 4;
    line(i.settings.reportFooter || 'MITWABA', M, fy); line(`${MISC.page[i.lang]} ${n + 1} ${MISC.of[i.lang]} ${pages.count}`, M, fy, { width: W, align: 'right' });
  }
  doc.end();
  await done;
}
