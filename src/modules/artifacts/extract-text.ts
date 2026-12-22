import ExcelJS from "exceljs";
import mammoth from "mammoth";

export const XLSX_MIME_TYPE =
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const DOCX_MIME_TYPE =
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/**
 * Default cap on how much of one file's text the model reads.
 * ponytail: per-file character budget, not a token count for the model in
 * use; override with `ArtifactModuleOptions.modelTextMaxChars`, and move to
 * a per-model token budget if several large files overflow the context.
 */
export const EXTRACTED_TEXT_MAX_CHARS = 100_000;
const TEXT_LIKE_MIME_TYPES = new Set([
	"application/json",
	"application/xml",
	"application/javascript",
]);

/** True for MIME types whose bytes already are text (csv, json, txt, ...). */
export function isTextLike(mimeType: string): boolean {
	const base = mimeType.split(";")[0].trim().toLowerCase();
	return base.startsWith("text/") || TEXT_LIKE_MIME_TYPES.has(base);
}

export const EXTRACT_MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;

/**
 * Sums uncompressed entry sizes from the zip central directory without
 * inflating anything; throws if the zip is malformed or over the cap.
 */
function assertUncompressedSizeWithinCap(data: Uint8Array): void {
	const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	// End Of Central Directory: 22 bytes + up to 64KB comment
	let eocd = -1;
	for (
		let i = buf.length - 22;
		i >= Math.max(0, buf.length - 22 - 0xffff);
		i--
	) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0)
		throw new Error("Invalid zip: end of central directory not found");
	const count = buf.readUInt16LE(eocd + 10);
	let pos = buf.readUInt32LE(eocd + 16);
	let total = 0;
	for (let n = 0; n < count; n++) {
		if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
			throw new Error("Invalid zip: bad central directory");
		}
		total += buf.readUInt32LE(pos + 24);
		if (total > EXTRACT_MAX_UNCOMPRESSED_BYTES) {
			throw new Error(
				`압축 해제 크기가 한도를 초과합니다 (uncompressed > ${EXTRACT_MAX_UNCOMPRESSED_BYTES} bytes)`,
			);
		}
		pos +=
			46 +
			buf.readUInt16LE(pos + 28) +
			buf.readUInt16LE(pos + 30) +
			buf.readUInt16LE(pos + 32);
	}
}

async function extractXlsx(data: Uint8Array): Promise<string> {
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.load(data as unknown as ArrayBuffer);
	const sheets: string[] = [];
	for (const sheet of workbook.worksheets) {
		const lines = [`## ${sheet.name}`];
		sheet.eachRow({ includeEmpty: false }, (row) => {
			const cells: string[] = [];
			for (let i = 1; i <= row.cellCount; i++) {
				cells.push(row.getCell(i).text);
			}
			while (cells.length && cells[cells.length - 1] === "") cells.pop();
			if (cells.length) lines.push(cells.join(" | "));
		});
		sheets.push(lines.join("\n"));
	}
	return sheets.join("\n\n");
}

/** True for MIME types `extractArtifactText` can turn into text. */
export function isTextExtractable(mimeType: string): boolean {
	return (
		mimeType === XLSX_MIME_TYPE ||
		mimeType === DOCX_MIME_TYPE ||
		isTextLike(mimeType)
	);
}

/**
 * Reads a file as text for the model: xlsx/docx are extracted, text formats
 * (csv, json, txt, ...) are decoded as they are. Returns undefined for
 * unsupported MIME types; throws if the file cannot be parsed.
 */
export async function extractArtifactText(
	input: {
		name: string;
		mimeType: string;
		data: Uint8Array;
	},
	maxChars = EXTRACTED_TEXT_MAX_CHARS,
): Promise<string | undefined> {
	let body: string;
	if (input.mimeType === XLSX_MIME_TYPE || input.mimeType === DOCX_MIME_TYPE) {
		assertUncompressedSizeWithinCap(input.data);
	}
	if (input.mimeType === XLSX_MIME_TYPE) {
		body = await extractXlsx(input.data);
	} else if (input.mimeType === DOCX_MIME_TYPE) {
		const { value } = await mammoth.extractRawText({
			buffer: Buffer.from(input.data),
		});
		body = value.replace(/\n{3,}/g, "\n\n").trim();
	} else if (isTextLike(input.mimeType)) {
		body = new TextDecoder().decode(input.data).trim();
	} else {
		return undefined;
	}

	const text = `# ${input.name}\n\n${body}`;
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}…(이하 생략, 전체 ${text.length}자)`;
}
