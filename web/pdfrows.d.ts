export interface PdfItem { str: string; x: number; y: number; w: number }
export interface PdfPage { items: PdfItem[] }
export function toLines(pages: PdfPage[], tolerance?: number): Array<{ y: number; items: PdfItem[] }>;
export function pdfToRows(pages: PdfPage[]): { rows: string[][]; headerFound: boolean };
export function rowsToTsv(rows: string[][]): string;
export function extractPages(pdfjs: unknown, data: Uint8Array, password?: string): Promise<{ pages: PdfPage[] } | { needsPassword: true; wrongPassword: boolean }>;
