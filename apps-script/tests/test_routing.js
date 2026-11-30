// Routing sheet parsing (orchestrator/routing.js): turns the "Routing (admin)"
// tab into routes. Pure, so no Google services are mocked.

const fs = require("fs");
const vm = require("vm");
const path = require("path");

const ROUTING_PATH = path.resolve(__dirname, "../orchestrator/routing.js");

function loadRouting() {
  const sandbox = vm.createContext({});
  vm.runInContext(fs.readFileSync(ROUTING_PATH, "utf8"), sandbox);
  return sandbox;
}

const FOLDER = (id) => `https://drive.google.com/drive/folders/${id}`;
const DOC = (id) => `https://docs.google.com/document/d/${id}/edit?tab=t.0`;
const SHEET = (id) => `https://docs.google.com/spreadsheets/d/${id}/edit?gid=0#gid=0`;

// Drive IDs are long; bare IDs must be at least 20 characters
const ID = {
  famliIn: "famliInputFolder000000001",
  childSupportIn: "childSupportInputFolder01",
  famliOut: "famliOutputFolder00000001",
  childSupportOut: "childSupportOutputFolder1",
  extract: "extractPromptDoc000000001",
  flyer: "flyerPromptDoc00000000001",
  rubric: "flyerRubricDoc00000000001",
  famliGlossary: "famliGlossarySheet0000001",
  childSupportGlossary: "childSupportGlossarySheet",
};

// The columns Laurel set up in the USDR front door (2026-11-24), in that order
const ROUTING_HEADER = [
  "Folder Path", "Program", "Content Type", "Audience", "Extraction Prompt", "Translation Prompt", "Rubric",
  "Glossary", "Glossary Tabs", "Active", "Input", "Output", "Language", "Statutes", "Fit Description",
];

function routingRow(overrides = {}) {
  const row = {
    "Folder Path": "Input Documents/FAMLI/Spanish",
    Program: "FAMLI",
    "Content Type": "Flyers",
    Audience: "Default",
    "Extraction Prompt": DOC(ID.extract),
    "Translation Prompt": DOC(ID.flyer),
    Rubric: DOC(ID.rubric),
    Glossary: SHEET(ID.famliGlossary),
    "Glossary Tabs": "FAMLI Spanish Glossary",
    Active: "YES",
    Input: FOLDER(ID.famliIn),
    Output: FOLDER(ID.famliOut),
    Language: "Spanish",
    Statutes: "YES",
    "Fit Description": "",
    ...overrides,
  };
  return ROUTING_HEADER.map((h) => row[h]);
}

const CHILD_SUPPORT_ROW = {
  "Folder Path": "Input Documents/Child Support/Spanish",
  Program: "Child Support",
  Glossary: SHEET(ID.childSupportGlossary),
  "Glossary Tabs": "",
  Statutes: "NO",
  "Fit Description": "Public-facing child support flyers for parents and caretakers",
  Input: FOLDER(ID.childSupportIn),
  Output: FOLDER(ID.childSupportOut),
};

function parse(rows) {
  // JSON round trip: objects built in the vm sandbox have a different Object
  // prototype, which toEqual treats as a mismatch
  return JSON.parse(JSON.stringify(loadRouting().parseRoutingSheet_(rows)));
}

describe("parseRoutingSheet_", () => {
  test("resolves FAMLI and Child Support rows into routes", () => {
    const { routes, rowProblems, fatalProblems } = parse([ROUTING_HEADER, routingRow(), routingRow(CHILD_SUPPORT_ROW)]);
    expect(rowProblems).toEqual([]);
    expect(fatalProblems).toEqual([]);
    expect(routes).toEqual([
      {
        path: "Input Documents/FAMLI/Spanish",
        program: "FAMLI",
        language: "Spanish",
        contentType: "Flyers",
        audience: "Default",
        fitDescription: "",
        statutes: true,
        extractionPrompt: { docId: ID.extract },
        translationPrompt: { docId: ID.flyer },
        rubric: { docId: ID.rubric },
        glossary: { sheetId: ID.famliGlossary, tabs: ["FAMLI Spanish Glossary"] },
        inputFolderId: ID.famliIn,
        outputFolderId: ID.famliOut,
        warnings: [],
      },
      {
        path: "Input Documents/Child Support/Spanish",
        program: "Child Support",
        language: "Spanish",
        contentType: "Flyers",
        audience: "Default",
        fitDescription: "Public-facing child support flyers for parents and caretakers",
        statutes: false,
        extractionPrompt: { docId: ID.extract },
        translationPrompt: { docId: ID.flyer },
        rubric: { docId: ID.rubric },
        // No Glossary Tabs: the glossary's first tab
        glossary: { sheetId: ID.childSupportGlossary, tabs: [] },
        inputFolderId: ID.childSupportIn,
        outputFolderId: ID.childSupportOut,
        warnings: [],
      },
    ]);
  });

  test("Glossary Tabs takes a comma-separated list of tabs to combine", () => {
    const { routes } = parse([
      ROUTING_HEADER,
      routingRow({ "Glossary Tabs": " Child Support Terms , Acronyms,,  " }),
    ]);
    expect(routes[0].glossary.tabs).toEqual(["Child Support Terms", "Acronyms"]);
  });

  test("finds columns by name, whatever their order, case or spacing, and ignores extra columns", () => {
    const shuffled = [...ROUTING_HEADER].reverse().map((h) => `  ${h.toUpperCase()} `);
    const row = [...routingRow()].reverse();
    const { routes } = parse([[...shuffled, "Owner notes"], [...row, "ask Billy"]]);
    expect(routes).toHaveLength(1);
    expect(routes[0].glossary.sheetId).toBe(ID.famliGlossary);
  });

  test("optional columns can be missing: Spanish, no statutes, first glossary tab, blank type / audience / fit", () => {
    const optional = ["Language", "Content Type", "Audience", "Glossary Tabs", "Statutes", "Fit Description"];
    const keep = ROUTING_HEADER.map((h, i) => (optional.includes(h) ? -1 : i)).filter((i) => i >= 0);
    const pick = (row) => keep.map((i) => row[i]);
    const { routes, fatalProblems } = parse([pick(ROUTING_HEADER), pick(routingRow())]);
    expect(fatalProblems).toEqual([]);
    expect(routes[0]).toMatchObject({
      // No Statutes column: the service's default (on), not NO
      language: "Spanish", statutes: null, contentType: "", audience: "", fitDescription: "",
      glossary: { sheetId: ID.famliGlossary, tabs: [] },
    });
  });

  test("a missing required column is fatal: no routes are returned", () => {
    const header = ROUTING_HEADER.filter((h) => h !== "Rubric");
    const { routes, fatalProblems } = parse([header, routingRow().filter((_, i) => ROUTING_HEADER[i] !== "Rubric")]);
    expect(routes).toEqual([]);
    expect(fatalProblems).toEqual(["Routing (admin) is missing columns: Rubric"]);
  });

  test("skips rows that aren't active, and blank rows", () => {
    const { routes, rowProblems } = parse([
      ROUTING_HEADER,
      routingRow({ Active: "NO" }),
      routingRow({ ...CHILD_SUPPORT_ROW, Active: "" }),
      ROUTING_HEADER.map(() => ""),
      routingRow({ ...CHILD_SUPPORT_ROW, Active: " yes " }),
    ]);
    expect(routes.map((r) => r.program)).toEqual(["Child Support"]);
    expect(rowProblems).toEqual([]);
  });

  test("N/A or None means no glossary (Glossary Tabs ignored); an empty Glossary falls back to the default", () => {
    const { routes, rowProblems } = parse([
      ROUTING_HEADER,
      routingRow({ Glossary: "N/A" }),
      routingRow({ ...CHILD_SUPPORT_ROW, Glossary: "none" }),
      routingRow({ "Folder Path": "Input Documents/SNAP/Spanish", Glossary: "", Input: FOLDER("snapInputFolder0000000001") }),
    ]);
    expect(rowProblems).toEqual([]);
    expect(routes.map((r) => r.glossary)).toEqual(["none", "none", null]);
    expect(routes[2].warnings).toEqual(["Glossary is empty; using the default (use N/A for no glossary)"]);
  });

  test("empty or wrong-kind links (other than Input) fall back to the default, with warnings", () => {
    const { routes, rowProblems } = parse([
      ROUTING_HEADER,
      routingRow({
        ...CHILD_SUPPORT_ROW,
        Output: "",
        "Extraction Prompt": "",
        "Translation Prompt": "Default Flyers",   // a name, not a link
        Rubric: SHEET(ID.famliGlossary),          // a spreadsheet, not a doc
        Glossary: DOC(ID.flyer),                  // a doc, not a spreadsheet
        Statutes: "maybe",
      }),
    ]);
    expect(rowProblems).toEqual([]);
    expect(routes[0]).toMatchObject({
      outputFolderId: null, extractionPrompt: null, translationPrompt: null, rubric: null, glossary: null,
      statutes: null, inputFolderId: ID.childSupportIn,
    });
    expect(routes[0].warnings).toEqual([
      "Output is empty; using the default",
      "Extraction Prompt is empty; using the default",
      "Translation Prompt isn't a Google Doc link; using the default",
      "Rubric isn't a Google Doc link; using the default",
      "Glossary isn't a spreadsheet link; using the default (use N/A for no glossary)",
      "Statutes should be YES or NO, not \"maybe\"; using the default",
    ]);
  });

  test("only a broken Input or an unsupported language stops a row", () => {
    const { routes, rowProblems } = parse([
      ROUTING_HEADER,
      routingRow({ Input: "FAMLI input folder", Language: "Chinese" }),
      routingRow({ ...CHILD_SUPPORT_ROW, Input: "" }),
    ]);
    expect(routes).toEqual([]);
    expect(rowProblems).toEqual([
      {
        rowNumber: 2, path: "Input Documents/FAMLI/Spanish", inputFolderId: null,
        messages: ["Input isn't a Drive folder link", "Language \"Chinese\" isn't supported yet (only Spanish)"],
      },
      {
        rowNumber: 3, path: "Input Documents/Child Support/Spanish", inputFolderId: null,
        messages: ["Input is empty"],
      },
    ]);
  });

  test("accepts bare Drive IDs and links with extra URL parts", () => {
    const { routes } = parse([
      ROUTING_HEADER,
      routingRow({
        Input: ID.famliIn,
        Output: `https://drive.google.com/drive/u/0/folders/${ID.famliOut}?usp=sharing`,
        "Translation Prompt": `https://docs.google.com/document/d/${ID.flyer}/edit?usp=drivesdk&ouid=1`,
        Glossary: ID.famliGlossary,
      }),
    ]);
    expect(routes[0]).toMatchObject({
      inputFolderId: ID.famliIn, outputFolderId: ID.famliOut,
      translationPrompt: { docId: ID.flyer }, glossary: { sheetId: ID.famliGlossary },
    });
  });

  test("active rows sharing an input folder are stopped (a file there could belong to either)", () => {
    const { routes, rowProblems } = parse([
      ROUTING_HEADER,
      routingRow(CHILD_SUPPORT_ROW),
      routingRow({ ...CHILD_SUPPORT_ROW, "Folder Path": "Input Documents/Child Support/Spanish/Letters" }),
    ]);
    expect(routes).toEqual([]);
    expect(rowProblems.map((p) => [p.rowNumber, p.messages])).toEqual([
      [2, ["Input folder is used by more than one active row (a file there could belong to either)"]],
      [3, ["Input folder is used by more than one active row (a file there could belong to either)"]],
    ]);
  });

  test("a duplicate Folder Path (just a label) only warns", () => {
    const { routes, rowProblems } = parse([
      ROUTING_HEADER,
      routingRow(),
      routingRow({ "Folder Path": "input documents/famli/spanish ", Input: FOLDER("otherInputFolder000000001") }),
    ]);
    expect(rowProblems).toEqual([]);
    expect(routes.map((r) => r.warnings)).toEqual([
      ["Folder Path is used by more than one active row (the front door's Start tab finds only the first)"],
      ["Folder Path is used by more than one active row (the front door's Start tab finds only the first)"],
    ]);
  });

  test("a blank Statutes cell means NO", () => {
    const { routes } = parse([ROUTING_HEADER, routingRow({ Statutes: "" })]);
    expect(routes[0].statutes).toBe(false);
  });

  test("an active row with an Input but no Folder Path is watched under a placeholder label, with a warning", () => {
    const { routes, rowProblems } = parse([ROUTING_HEADER, routingRow({ "Folder Path": "" })]);
    expect(rowProblems).toEqual([]);
    expect(routes[0].path).toBe("Routing (admin) row 2");
    expect(routes[0].warnings).toEqual(["Folder Path is empty; using \"Routing (admin) row 2\" as its label"]);
  });

  test("an inactive duplicate doesn't conflict with the active row", () => {
    const { routes } = parse([ROUTING_HEADER, routingRow(), routingRow({ Active: "NO" })]);
    expect(routes).toHaveLength(1);
  });
});
