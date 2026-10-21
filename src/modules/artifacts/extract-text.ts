import ExcelJS from "exceljs";
import mammoth from "mammoth";

export const XLSX_MIME_TYPE =
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const DOCX_MIME_TYPE =
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const EXTRACTED_TEXT_MAX_CHARS = 20_000;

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
