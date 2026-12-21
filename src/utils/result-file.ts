/** Tool results longer than this are saved as a file instead of inlined. */
export const INLINE_RESULT_MAX_CHARS = 20_000;
const PREVIEW_ROWS = 20;
const PREVIEW_CHARS = 2_000;

export type ResultFile = {
	extension: "csv" | "json" | "txt";
	mimeType: string;
	data: Uint8Array;
	/**
	 * What the model gets to see: the whole content when it fits the budget,
	 * otherwise its head plus the total size.
	 */
	preview: string;
	/** True when `preview` is the whole content. */
	complete: boolean;
	rows?: number;
	columns?: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function csvCell(value: unknown): string {
	if (value === null || value === undefined) return "";
	const text =
		typeof value === "object" ? JSON.stringify(value) : String(value);
	return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * Picks a file format for a large tool result by its shape: an array of
 * records becomes CSV (every row, every column), other JSON stays JSON, and
 * anything else is plain text. Nothing is summarized or dropped.
 */
export function toResultFile(text: string, modelMaxChars = 0): ResultFile {
	const encode = (value: string) => new TextEncoder().encode(value);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = undefined;
	}

	if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isRecord)) {
		const columns = [...new Set(parsed.flatMap((row) => Object.keys(row)))];
		const lines = [
			columns.map(csvCell).join(","),
			...parsed.map((row) => columns.map((key) => csvCell(row[key])).join(",")),
		];
		const content = lines.join("\n");
		const complete = content.length <= modelMaxChars;
		return {
			extension: "csv",
			mimeType: "text/csv",
			// BOM: spreadsheet apps otherwise misread UTF-8 (e.g. Korean) cells.
			data: encode(`\uFEFF${lines.join("\r\n")}\r\n`),
			preview: complete
				? content
				: `${lines.slice(0, PREVIEW_ROWS + 1).join("\n")}\n…(전체 ${parsed.length}행 × ${columns.length}열 중 앞 ${Math.min(PREVIEW_ROWS, parsed.length)}행만 표시)`,
			complete,
			rows: parsed.length,
			columns,
		};
	}

	const isJson = parsed !== undefined && typeof parsed === "object";
	return {
		extension: isJson ? "json" : "txt",
		mimeType: isJson ? "application/json" : "text/plain",
		data: encode(text),
		preview:
			text.length <= modelMaxChars
				? text
				: `${text.slice(0, PREVIEW_CHARS)}\n…(전체 ${text.length}자 중 앞 ${Math.min(PREVIEW_CHARS, text.length)}자만 표시)`,
		complete: text.length <= modelMaxChars,
	};
}
