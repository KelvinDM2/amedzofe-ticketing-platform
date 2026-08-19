const PDFDocument = require('pdfkit');

function csvEscape(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// columns: [{ key, label }]; rows: array of plain objects
function toCsv(columns, rows) {
  const header = columns.map((c) => csvEscape(c.label)).join(',');
  const lines = rows.map((row) => columns.map((c) => csvEscape(row[c.key])).join(','));
  return [header, ...lines].join('\r\n') + '\r\n';
}

// sections: [{ heading, columns: [{key,label}], rows: [...] }]
// A hand-rolled tabular layout -- pdfkit's core has no table widget, and
// pulling in a table plugin for a handful of report sections a day isn't
// worth the extra dependency at this scale.
function renderTabularPdf({ title, subtitle, sections }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4' });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    doc.fontSize(18).text(title, { align: 'left' });
    if (subtitle) {
      doc.moveDown(0.2);
      doc.fontSize(10).fillColor('#555').text(subtitle);
      doc.fillColor('#000');
    }
    doc.moveDown(1);

    for (const section of sections) {
      if (doc.y > doc.page.height - doc.page.margins.bottom - 100) {
        doc.addPage();
      }

      doc.fontSize(13).text(section.heading);
      doc.moveDown(0.3);

      const colWidth = pageWidth / section.columns.length;
      const startX = doc.page.margins.left;
      let y = doc.y;

      doc.fontSize(9).font('Helvetica-Bold');
      section.columns.forEach((col, i) => {
        doc.text(col.label, startX + i * colWidth, y, { width: colWidth, align: i === 0 ? 'left' : 'right' });
      });
      doc.font('Helvetica');
      y += 16;
      doc.moveTo(startX, y - 2).lineTo(startX + pageWidth, y - 2).strokeColor('#ccc').stroke();

      for (const row of section.rows) {
        if (y > doc.page.height - doc.page.margins.bottom - 30) {
          doc.addPage();
          y = doc.page.margins.top;
        }
        section.columns.forEach((col, i) => {
          const value = row[col.key];
          let display = value ?? '';
          if (typeof value === 'number') {
            display = col.format === 'integer' ? String(value) : value.toFixed(2);
          }
          doc.fontSize(9).text(String(display), startX + i * colWidth, y, { width: colWidth, align: i === 0 ? 'left' : 'right' });
        });
        y += 15;
      }

      doc.y = y + 10;
      doc.moveDown(0.5);
    }

    doc.end();
  });
}

module.exports = { toCsv, renderTabularPdf };
