// Printable documents (payslip, away plan authorisation, per diem register):
// a shared frame with the FKF crest, a paper-size picker (A4 / A5 / Letter)
// and Print / Close buttons. The toolbar never prints. The chosen size is
// remembered per document type in this browser.

export type PaperSize = 'A4' | 'A5' | 'Letter';

/** Absolute URL, because the document is written into a blank new window. */
export const fkfLogoUrl = () => `${window.location.origin}/fkf-logo.png`;

export const esc = (v: unknown) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PAGE: Record<PaperSize, { css: string; width: string; zoom: number }> = {
  A4:     { css: 'A4 portrait',     width: '186mm', zoom: 1 },
  Letter: { css: 'letter portrait', width: '190mm', zoom: 1 },
  A5:     { css: 'A5 portrait',     width: '186mm', zoom: 0.7 },   // same layout, scaled to half A4
};

export interface PrintShellOptions {
  title: string;
  body: string;               // the document's HTML (inside the page)
  css?: string;               // document-specific styles
  kind: string;               // e.g. 'payslip' — remembers the size per kind
  defaultSize?: PaperSize;
  sizes?: PaperSize[];
}

export function printShell(o: PrintShellOptions): string {
  const sizes = o.sizes ?? ['A4', 'A5', 'Letter'];
  const def = o.defaultSize ?? 'A4';
  const pageJson = JSON.stringify(PAGE);
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title)}</title>
<style id="page-size">@page { size: A4 portrait; margin: 12mm; }</style>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: #e5e7eb; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 12px; color: #1f2937; }
  .toolbar { position: sticky; top: 0; z-index: 10; display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
             padding: 10px 16px; background: #111827; color: #fff; font-size: 13px; }
  .toolbar .grow { flex: 1; }
  .toolbar button { border: 1px solid #4b5563; background: #1f2937; color: #fff; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  .toolbar button.on { background: #fff; color: #111827; border-color: #fff; font-weight: 700; }
  .toolbar button.print { background: #15803d; border-color: #15803d; font-weight: 700; }
  .sheet { background: #fff; margin: 16px auto; padding: 12mm; box-shadow: 0 2px 12px rgba(0,0,0,.15); }
  .doc { width: 186mm; }
  /* Letterhead */
  .lh { display: flex; align-items: center; gap: 14px; padding-bottom: 10px; margin-bottom: 14px; border-bottom: 3px solid #111827; position: relative; }
  .lh::after { content: ''; position: absolute; left: 0; right: 0; bottom: -6px; height: 3px;
               background: linear-gradient(90deg, #dc2626 0 33%, #111827 33% 66%, #15803d 66% 100%); }
  .lh img { width: 64px; height: auto; }
  .lh .org { font-size: 17px; font-weight: 800; letter-spacing: .3px; color: #111827; white-space: nowrap; }
  .lh .doc-title { max-width: 45%; }
  .lh .org-sub { font-size: 10.5px; color: #4b5563; margin-top: 2px; }
  .lh .doc-title { margin-left: auto; text-align: right; }
  .lh .doc-title h2 { font-size: 15px; letter-spacing: 1px; color: #111827; }
  .lh .doc-title p { font-size: 10.5px; color: #4b5563; }
  @media print {
    html, body { background: #fff; }
    .toolbar { display: none !important; }
    .sheet { margin: 0; padding: 0; box-shadow: none; width: auto !important; }
    .no-print { display: none !important; }
    tr, .keep { break-inside: avoid; }
  }
  ${o.css ?? ''}
</style>
</head><body>
<div class="toolbar">
  <span>Paper:</span>
  ${sizes.map(s => `<button type="button" data-size="${s}">${s}</button>`).join('')}
  <span class="grow"></span>
  <button type="button" class="print" onclick="window.print()">🖨 Print / Save as PDF</button>
  <button type="button" onclick="window.close()">Close</button>
</div>
<div class="sheet"><div class="doc">${o.body}</div></div>
<script>
(function () {
  var PAGE = ${pageJson}, key = 'fkf-print-size-${o.kind}', size = '${def}';
  try { var saved = localStorage.getItem(key); if (saved && PAGE[saved]) size = saved; } catch (e) {}
  function apply(s) {
    size = s;
    document.getElementById('page-size').textContent = '@page { size: ' + PAGE[s].css + '; margin: ' + (s === 'A5' ? '8mm' : '12mm') + '; }';
    // lay the document out at its full width, then scale (A5 = A4 layout at 70%)
    var doc = document.querySelector('.doc'), sheet = document.querySelector('.sheet');
    doc.style.width = PAGE[s].width;
    doc.style.zoom = PAGE[s].zoom;
    sheet.style.width = 'calc(' + PAGE[s].width + ' * ' + PAGE[s].zoom + ' + 24mm)';
    Array.prototype.forEach.call(document.querySelectorAll('[data-size]'), function (b) {
      b.className = b.getAttribute('data-size') === s ? 'on' : '';
    });
    try { localStorage.setItem(key, s); } catch (e) {}
  }
  Array.prototype.forEach.call(document.querySelectorAll('[data-size]'), function (b) {
    b.addEventListener('click', function () { apply(b.getAttribute('data-size')); });
  });
  apply(size);
})();
</script>
</body></html>`;
}

/** Letterhead block used at the top of every FKF document. */
export function letterhead(title: string, sub: string[] = [], opts: { logoOnly?: boolean } = {}): string {
  return `<div class="lh">
    <img src="${fkfLogoUrl()}" alt="Football Kenya Federation"${opts.logoOnly ? ' style="width:80px"' : ''}>
    ${opts.logoOnly ? '' : `<div><div class="org">FOOTBALL KENYA FEDERATION</div>
      <div class="org-sub">Kandanda House, Kasarani, Nairobi · www.footballkenya.org</div></div>`}
    <div class="doc-title"><h2>${esc(title)}</h2>${sub.map(s => `<p>${s}</p>`).join('')}</div>
  </div>`;
}

export function openPrintWindow(html: string): void {
  const w = window.open('', '_blank');
  if (!w) { alert('Allow pop-ups for this site to open the document.'); return; }
  w.document.write(html);
  w.document.close();
}
