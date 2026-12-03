// services/excelExport.ts: Excel files keep 2 decimals and leading zeros.
import { describe, expect, test } from 'vitest';
import { writeFileSync } from 'node:fs';
import { buildXlsx, crc32, csvToSheet, parseCsv } from '../services/excelExport';

describe('CSV → sheet', () => {
  test('parses quotes, commas, CRLF and a BOM', () => {
    expect(parseCsv('﻿"A, Ltd","say ""hi"""\r\nx,1\r\n')).toEqual([['A, Ltd', 'say "hi"'], ['x', '1']]);
  });

  test('amounts become numbers shown with 2 decimals; IDs and account numbers stay text', () => {
    const s = csvToSheet('Employee ID,Account Number,Net Pay (KES)\r\nFKF000001,0123456789,100000.00\r\nFKF000002,0099,100767.50\r\nTOTAL,,200767.50', 'Bank');
    expect(s.rows[1]).toEqual(['FKF000001', '0123456789', { money: 100000 }]);
    expect(s.rows[2]).toEqual(['FKF000002', '0099', { money: 100767.5 }]);
    expect(s.boldRows).toEqual([0, 3]);       // header and TOTAL
  });

  test('crc32 matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789')).toString(16)).toBe('cbf43926');
  });
});

describe('the .xlsx file', () => {
  test('is a zip with the parts Excel needs, and money cells use the #,##0.00 style', () => {
    const bytes = buildXlsx([csvToSheet('Name,Account,Net\r\nTest Employee,0123456789,100767.50\r\nOther,0000001,100000.00', 'Bank')]);
    expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([0x50, 0x4b, 0x03, 0x04]);     // "PK\3\4"
    const text = new TextDecoder().decode(bytes);
    for (const part of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/styles.xml', 'xl/worksheets/sheet1.xml']) {
      expect(text).toContain(part);
    }
    expect(text).toContain('<c r="C2" s="2"><v>100767.5</v></c>');                       // number, style 2 = #,##0.00
    expect(text).toContain('<t xml:space="preserve">0123456789</t>');                     // text keeps the zero
    expect(text).toContain('numFmtId="4"');
    if (process.env.XLSX_OUT) writeFileSync(process.env.XLSX_OUT, bytes);                 // for opening in Excel by hand
  });
});
