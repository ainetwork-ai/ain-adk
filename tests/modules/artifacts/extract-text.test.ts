import { readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import {
	DOCX_MIME_TYPE,
	EXTRACT_MAX_UNCOMPRESSED_BYTES,
	EXTRACTED_TEXT_MAX_CHARS,
	extractArtifactText,
	XLSX_MIME_TYPE,
} from "@/modules/artifacts/extract-text";

async function xlsx(rows: ExcelJS.CellValue[][]): Promise<Uint8Array> {
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet("실적");
	for (const r of rows) ws.addRow(r);
	return new Uint8Array(await wb.xlsx.writeBuffer());
}

/** Rewrites the first central-directory entry's uncompressed-size field. */
function claimUncompressedSize(zip: Uint8Array, size: number): Uint8Array {
	const buf = Buffer.from(zip);
	const at = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
	buf.writeUInt32LE(size, at + 24);
	return new Uint8Array(buf);
}

describe("extractArtifactText", () => {
	it("rejects xlsx/docx whose declared uncompressed size exceeds the cap, without parsing", async () => {
		const huge = EXTRACT_MAX_UNCOMPRESSED_BYTES + 1;
		const bomb = claimUncompressedSize(await xlsx([["a"]]), huge);
		await expect(
			extractArtifactText({ name: "b.xlsx", mimeType: XLSX_MIME_TYPE, data: bomb }),
		).rejects.toThrow(/압축 해제|uncompressed/i);
		const docx = claimUncompressedSize(readFileSync("tests/fixtures/sample.docx"), huge);
		await expect(
			extractArtifactText({ name: "b.docx", mimeType: DOCX_MIME_TYPE, data: docx }),
		).rejects.toThrow(/압축 해제|uncompressed/i);
	});

	it("throws on a non-zip body", async () => {
		await expect(
			extractArtifactText({
				name: "x.xlsx",
				mimeType: XLSX_MIME_TYPE,
				data: new Uint8Array([1, 2, 3]),
			}),
		).rejects.toThrow();
	});

	it("extracts xlsx sheets as '## 시트명' + ' | '-joined rows, skipping empty rows, using computed values", async () => {
		const data = await xlsx([
			["월", "매출"],
			[],
			["1월", 100],
			["2월", { formula: "B3*2", result: 200 }],
		]);
		const text = await extractArtifactText({
			name: "실적표.xlsx",
			mimeType: XLSX_MIME_TYPE,
			data,
		});
		expect(text).toBe("# 실적표.xlsx\n\n## 실적\n월 | 매출\n1월 | 100\n2월 | 200");
	});

	it("extracts docx paragraphs", async () => {
		const text = await extractArtifactText({
			name: "보고.docx",
			mimeType: DOCX_MIME_TYPE,
			data: readFileSync("tests/fixtures/sample.docx"),
		});
		expect(text).toBe("# 보고.docx\n\n주간 보고\n\n매출 120");
	});

	it("reads text formats whole, up to the given budget", async () => {
		const csv = `id,name\n${Array.from({ length: 3_000 }, (_, i) => `${i},고객-${i}`).join("\n")}`;
		const input = {
			name: "rows.csv",
			mimeType: "text/csv; charset=utf-8",
			data: new TextEncoder().encode(`\uFEFF${csv}`),
		};
		expect(await extractArtifactText(input)).toBe(`# rows.csv\n\n${csv}`);
		expect(await extractArtifactText(input, 100)).toMatch(
			/^# rows\.csv\n\nid,name\n[\s\S]{0,90}…\(이하 생략, 전체 \d+자\)$/,
		);
	});

	it("truncates to EXTRACTED_TEXT_MAX_CHARS with a total-length note", async () => {
		const data = await xlsx([
			["a".repeat(50_000), "b".repeat(50_000), "c".repeat(50_000)],
		]);
		const text = await extractArtifactText({
			name: "big.xlsx",
			mimeType: XLSX_MIME_TYPE,
			data,
		});
		expect(text?.length).toBeLessThanOrEqual(EXTRACTED_TEXT_MAX_CHARS + 40);
		expect(text).toMatch(/…\(이하 생략, 전체 \d+자\)$/);
	});

	it("returns undefined for unsupported mime types", async () => {
		await expect(
			extractArtifactText({
				name: "a.png",
				mimeType: "image/png",
				data: new Uint8Array([1]),
			}),
		).resolves.toBeUndefined();
	});

	it("throws on a corrupt xlsx", async () => {
		await expect(
			extractArtifactText({
				name: "x.xlsx",
				mimeType: XLSX_MIME_TYPE,
				data: new Uint8Array([1, 2, 3]),
			}),
		).rejects.toThrow();
	});
});
