import ExcelJS from "exceljs";
import mammoth from "mammoth";

export const XLSX_MIME_TYPE =
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const DOCX_MIME_TYPE =
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const EXTRACTED_TEXT_MAX_CHARS = 20_000;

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

/**
 * Extracts plain text from xlsx/docx. Returns undefined for unsupported
 * MIME types; throws if the file cannot be parsed.
 */
export async function extractArtifactText(input: {
	name: string;
	mimeType: string;
	data: Uint8Array;
}): Promise<string | undefined> {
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
	} else {
		return undefined;
	}

	const text = `# ${input.name}\n\n${body}`;
	if (text.length <= EXTRACTED_TEXT_MAX_CHARS) return text;
	return `${text.slice(0, EXTRACTED_TEXT_MAX_CHARS)}…(이하 생략, 전체 ${text.length}자)`;
}
