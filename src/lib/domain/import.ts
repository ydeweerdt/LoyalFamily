/**
 * Import parser (DESIGN §3: pure — text in → cards out).
 *
 * Input is our own export format ("loyalfamily-json-v1") — the exact document
 * /api/export produces, so every backup is re-importable. Forgiving per card:
 * a bad entry is skipped with a reason instead of failing the whole file.
 */
import {
	validColor,
	validBarcodeValue,
	validUuid,
	validVisibility,
	validDisplayName,
	validComment,
	symbologyValueError
} from '$lib/domain/validation';
import { getBrand } from '$lib/brands';
import { uuid } from '$lib/domain/uuid';
import { SYMBOLOGIES, type Card } from '$lib/types';

export const EXPORT_FORMAT = 'loyalfamily-json-v1';

export interface ImportedCard {
	id: string;
	brand_id: string | null;
	name: string;
	color: string;
	barcode_value: string;
	symbology: Card['symbology'];
	visibility: 'private' | 'shared';
	comment: string | null;
}

export interface ParseResult {
	source: 'loyalfamily-json-v1';
	cards: ImportedCard[];
	skipped: { index: number; reason: string }[];
}

export class ParseError extends Error {}

const DEFAULT_COLOR = '#495057';

export function parseExport(text: string): ParseResult {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new ParseError('file is not valid JSON');
	}

	if (Array.isArray(data)) return { ...parseCanonicalList(data), source: 'loyalfamily-json-v1' };
	if (!data || typeof data !== 'object') throw new ParseError('file is not a JSON object or array');

	const obj = data as Record<string, unknown>;
	if (obj.format === EXPORT_FORMAT || Array.isArray(obj.cards)) {
		const cards = Array.isArray(obj.cards) ? obj.cards : [];
		return { ...parseCanonicalList(cards), source: EXPORT_FORMAT };
	}

	throw new ParseError(`unrecognized file: expected a ${EXPORT_FORMAT} export`);
}

/* ---------- canonical ---------- */

function parseCanonicalList(list: unknown[]): Omit<ParseResult, 'source'> {
	const cards: ImportedCard[] = [];
	const skipped: { index: number; reason: string }[] = [];
	list.forEach((raw, index) => {
		if (!raw || typeof raw !== 'object') return void skipped.push({ index, reason: 'not an object' });
		const c = raw as Record<string, unknown>;
		if (!validBarcodeValue(c.barcode_value)) return void skipped.push({ index, reason: 'missing or invalid barcode_value' });
		// Same rules as POST /api/cards (issue #30): a backup must not smuggle in
		// values the API rejects — per card, skipped with a reason.
		if (typeof c.name === 'string' && c.name.trim().length > 0 && !validDisplayName(c.name))
			return void skipped.push({ index, reason: 'name must be 1-64 chars' });
		if (c.comment !== undefined && c.comment !== null && !validComment(c.comment))
			return void skipped.push({ index, reason: 'comment max 200 chars' });
		const brandId = typeof c.brand_id === 'string' ? c.brand_id : null;
		if (brandId !== null && !getBrand(brandId)) return void skipped.push({ index, reason: 'unknown brand_id' });
		const symbology = validSymb(c.symbology) ? c.symbology : guessSymbology(c.barcode_value);
		const valueError = symbologyValueError(c.barcode_value, symbology);
		if (valueError) return void skipped.push({ index, reason: valueError });
		cards.push({
			id: validUuid(c.id) ? c.id : uuid(),
			brand_id: brandId,
			name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : 'Card',
			color: validColor(c.color) ? c.color : DEFAULT_COLOR,
			barcode_value: c.barcode_value,
			symbology,
			visibility: validVisibility(c.visibility) ? c.visibility : 'private',
			comment: typeof c.comment === 'string' ? c.comment : null
		});
	});
	return { cards, skipped };
}

/* ---------- helpers ---------- */

function validSymb(s: unknown): s is Card['symbology'] {
	return typeof s === 'string' && (SYMBOLOGIES as readonly string[]).includes(s);
}

/** Fallback symbology from the value shape when the export carries none. */
export function guessSymbology(value: string): Card['symbology'] {
	if (/^\d{13}$/.test(value)) return 'EAN_13';
	if (/^\d{12}$/.test(value)) return 'UPC_A';
	if (/^https?:\/\//i.test(value) || value.length > 40 || /[^0-9A-Za-z\-_./:]/.test(value)) return 'QR';
	return 'CODE_128';
}
