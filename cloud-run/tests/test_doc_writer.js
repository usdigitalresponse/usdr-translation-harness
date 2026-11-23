// Cell ranges used to place and format text in the review doc's table
// (translate/doc-writer.js getCellIndices). Shapes follow the Docs API:
// a cell's content is a list of paragraphs, each ending in "\n".

const { getCellIndices, reviewNotes, structureRequests } = require("../translate/doc-writer.js");

/** A cell whose paragraphs start at `start`, one per line of text (each line + "\n"). */
function cell(start, ...lines) {
  let index = start;
  const content = (lines.length ? lines : [""]).map((line) => {
    const begin = index;
    index += line.length + 1;
    return {
      startIndex: begin, endIndex: index,
      paragraph: { elements: [{ startIndex: begin, endIndex: index, textRun: { content: `${line}\n` } }] },
    };
  });
  return { content };
}

const tableOf = (...rows) => ({ table: { tableRows: rows.map((cells) => ({ tableCells: cells })) } });

describe("getCellIndices", () => {
  test("empty cells: start and end of the empty paragraph (where text is inserted)", () => {
    expect(getCellIndices(tableOf([cell(5), cell(7)]))).toEqual([[{ start: 5, end: 6 }, { start: 7, end: 8 }]]);
  });

  test("a single-line cell spans its text", () => {
    expect(getCellIndices(tableOf([cell(10, "Hola")]))).toEqual([[{ start: 10, end: 15 }]]);
  });

  test("a cell with a line break spans every line, not just the first", () => {
    // "123 Main St" (11 + 1) then "Suite 4" (7 + 1): 10..30
    expect(getCellIndices(tableOf([cell(10, "123 Main St", "Suite 4")]))).toEqual([[{ start: 10, end: 30 }]]);
  });

  test("a cell without a paragraph is an error", () => {
    expect(() => getCellIndices(tableOf([{ content: [{ table: {} }] }]))).toThrow("missing expected paragraph");
  });
});

// Notes shown above the review doc's table (size and document fit)
describe("reviewNotes", () => {
  const fit = (matches, note) => ({ metadata: { document_fit: { matches, note } } });

  test("no notes for a green document that fits", () => {
    expect(reviewNotes({ size: { category: "green", pages: 1, blocks: 30 }, ...fit(true, "") })).toEqual([]);
  });

  test("no notes when size and fit weren't recorded (older translations)", () => {
    expect(reviewNotes({ metadata: {} })).toEqual([]);
    expect(reviewNotes({})).toEqual([]);
  });

  test("size note for a yellow document, with pages and pieces of text", () => {
    expect(reviewNotes({ size: { category: "yellow", pages: 4, blocks: 150 } })).toEqual([
      "This document is larger than the pilot is designed for (4 pages, 150 separate pieces of text). " +
        "Review the translation with extra care.",
    ]);
  });

  test("size note says 'about' for estimated page counts (Word)", () => {
    const [note] = reviewNotes({ size: { category: "yellow", pages: 3, pagesEstimated: true, blocks: 40 } });
    expect(note).toContain("(about 3 pages, 40 separate pieces of text)");
  });

  test("size note without a page count (yellow on blocks only)", () => {
    const [note] = reviewNotes({ size: { category: "yellow", blocks: 130 } });
    expect(note).toContain("(130 separate pieces of text)");
  });

  test("fit note uses the model's note", () => {
    expect(reviewNotes(fit(false, " This is a technical tax form, not a public flyer. "))).toEqual([
      "This may not be the kind of document this translation setup is designed for: " +
        "This is a technical tax form, not a public flyer.",
    ]);
  });

  test("fit note falls back to a generic reason when the model left the note empty", () => {
    expect(reviewNotes(fit(false, ""))).toEqual([
      "This may not be the kind of document this translation setup is designed for: the model flagged it as a poor fit.",
    ]);
  });

  test("size note first, then fit note", () => {
    const notes = reviewNotes({ size: { category: "yellow", pages: 5, blocks: 180 }, ...fit(false, "A legal notice.") });
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/^This document is larger/);
    expect(notes[1]).toMatch(/A legal notice\.$/);
  });
});

describe("structureRequests", () => {
  const tableIndex = (requests) => requests.find((r) => r.insertTable).insertTable.location.index;

  test("without notes: title, then the table right after it", () => {
    const requests = structureRequests("Title", 3);
    expect(requests[0].insertText).toEqual({ text: "Title\n", location: { index: 1 } });
    expect(requests.some((r) => r.updateTextStyle?.textStyle?.italic)).toBe(false);
    expect(tableIndex(requests)).toBe(7);
  });

  test("with notes: each note is an italic paragraph between the title and the table", () => {
    const requests = structureRequests("T", 3, ["N1", "N2"]);
    expect(requests[0].insertText).toEqual({ text: "T\nN1\nN2\n", location: { index: 1 } });
    // "T" is 1..2; "N1\n" 3..5; "N2\n" 6..8; the table goes at 9
    const italic = requests.find((r) => r.updateTextStyle?.textStyle?.italic).updateTextStyle;
    expect(italic.range).toEqual({ startIndex: 3, endIndex: 8 });
    const normal = requests.find((r) => r.updateParagraphStyle?.paragraphStyle?.namedStyleType === "NORMAL_TEXT");
    expect(normal.updateParagraphStyle.range).toEqual({ startIndex: 3, endIndex: 8 });
    expect(tableIndex(requests)).toBe(9);
  });
});
