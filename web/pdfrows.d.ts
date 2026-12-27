export interface PdfItem { str: string; x: number; y: number; w: number }
export interface PdfPage { items: PdfItem[] }
export function toLines(pages: PdfPage[], tolerance?: number): Array<{ y: number; items: PdfItem[] }>;
export function pdfToRows(pages: PdfPage[]): { rows: string[][]; headerFound: boolean };
export function rowsToTsv(rows: string[][]): string;
export function extractPages(pdfjs: unknown, data: Uint8Array, password?: string): Promise<{ pages: PdfPage[] } | { needsPassword: true; wrongPassword: boolean }>;
export interface GpayGroup { label: string; bank: string; digits: string; card: boolean; rows: string[][] }
export function gpayFromPages(pages: PdfPage[]): { groups: GpayGroup[]; count: number; sentPaise: number; receivedPaise: number; unread: number; stated: { sentPaise: number; receivedPaise: number } | null } | null;
export function gpayAccountId(group: GpayGroup, accounts: Array<{ id: string; kind: string; institution: string; mask: string }>): string | null;
export const GPAY_TSV_HEADER: string[];
