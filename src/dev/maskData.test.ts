import { describe, expect, it } from "vitest";
import { isAddress, isRowOf, lineModes, maskPiece, maskText, personalValues, pieceModes, scrubber, signerNames } from "./casDump.test";
import { maskFileName, maskJson, maskNumber, maskString, maskXml, shape } from "./maskData";

describe("masking a data file for a dump", () => {
  it("keeps only the shape of text that could say who someone is", () => {
    expect(shape("Asha K 12")).toBe("Aaaa A 99");
    expect(maskString("FirstName", "Asha")).toBe("Aaaa");
    expect(maskString("CityOrTownOrDistrict", "Pune")).toBe("Aaaa");
    expect(maskString("Remarks", "ABCDE1234F")).toBe("AAAAA9999A");
    expect(maskString("Deductor", "MUMA12345B")).toBe("AAAA99999A");
    expect(maskString("Note", "write to someone@example.com")).toBe("aaaaa aa aaaaaaa@aaaaaaa.aaa");
    expect(maskString("BankAccountNo", "123456")).toBe("999999");
    expect(maskString("Reference", "123456789012")).toBe("999999999999");
    expect(maskString("DOB", "1990-01-31")).toBe("9999-99-99");
    expect(maskString("Description", "Savings interest from a bank")).toBe("Aaaaaaa aaaaaaaa aaaa a aaaa");
  });

  it("keeps what a reader needs: days, figures, ISINs and short codes", () => {
    expect(maskString("DateOfSale", "2025-07-14")).toBe("2025-07-14");
    expect(maskString("Amount", "1,25,000.50")).toBe("1,25,000.50");
    expect(maskString("Amount", "-4200")).toBe("-4200");
    expect(maskString("ISINCode", "INE000A01010")).toBe("INE000A01010");
    expect(maskString("ResidentialStatus", "RES")).toBe("RES");
    expect(maskString("Section", "10(38)")).toBe("10(38)");
  });

  it("keeps an amount and masks a number that is an id", () => {
    expect(maskNumber("TotalIncome", 1250000)).toBe(1250000);
    expect(maskNumber("StandardDeduction", 50000)).toBe(50000);
    expect(maskNumber("IncomeFromAbroad", 1200)).toBe(1200);
    expect(maskNumber("GrossReceipts", 2400000)).toBe(2400000);
    expect(maskNumber("PinCode", 560001)).toBe("999999");
    expect(maskNumber("MobileNo", 9000000000)).toBe("9999999999");
    expect(maskNumber("Anything", 123456789012345)).toBe("999999999999999");
  });

  it("masks a JSON value leaf by leaf, an array's items by the array's key", () => {
    const masked = maskJson({
      PersonalInfo: { AssesseeName: { FirstName: "Asha", SurNameOrOrgName: "Kumar" }, PAN: "ABCDE1234F", Address: { PinCode: 560001, StateCode: "29" } },
      Schedule112A: [{ ISINCode: "INF000A01012", SaleValue: 246810, ShareUnitName: "Some Fund Growth" }],
      Names: ["Asha", "Ravi"],
      Flag: true,
      Nothing: null,
    });
    expect(masked).toEqual({
      PersonalInfo: { AssesseeName: { FirstName: "Aaaa", SurNameOrOrgName: "Aaaaa" }, PAN: "AAAAA9999A", Address: { PinCode: "999999", StateCode: "29" } },
      Schedule112A: [{ ISINCode: "INF000A01012", SaleValue: 246810, ShareUnitName: "Aaaa Aaaa Aaaaaa" }],
      Names: ["Aaaa", "Aaaa"],
      Flag: true,
      Nothing: null,
    });
    expect(JSON.stringify(masked)).not.toMatch(/Asha|Kumar|ABCDE|560001/);
  });

  it("masks an XML file's text and attributes and keeps its tags", () => {
    const xml = '<?xml version="1.0"?>\n<ITR:ITR2 xmlns:ITR="http://example.invalid/itr" id="ABCDE1234F">\n  <!-- Asha -->\n  <ITR:FirstName>Asha</ITR:FirstName>\n  <ITR:PAN>ABCDE1234F</ITR:PAN>\n  <ITR:PinCode>560001</ITR:PinCode>\n  <ITR:TotalIncome>1250000</ITR:TotalIncome>\n  <ITR:Status>I</ITR:Status>\n  <ITR:Empty/>\n</ITR:ITR2>\n';
    expect(maskXml(xml)).toBe(
      '<?xml version="1.0"?>\n<ITR:ITR2 xmlns:ITR="http://example.invalid/itr" id="AAAAA9999A">\n  <!-- -->\n  <ITR:FirstName>Aaaa</ITR:FirstName>\n  <ITR:PAN>AAAAA9999A</ITR:PAN>\n  <ITR:PinCode>999999</ITR:PinCode>\n  <ITR:TotalIncome>1250000</ITR:TotalIncome>\n  <ITR:Status>I</ITR:Status>\n  <ITR:Empty/>\n</ITR:ITR2>\n',
    );
  });

  it("takes a PAN, a long number and an e-mail address out of a file's name, and leaves a date", () => {
    expect(maskFileName("ABCDE1234F_2025-26_AIS")).toBe("PAN#_2025-26_AIS");
    expect(maskFileName("abcde1234f_20261220")).toBe("PAN#_20261220");
    expect(maskFileName("123456789012345")).toBe("#");
    expect(maskFileName("statement someone@example.com")).toBe("statement #@#");
  });

  it("masks the lines under a heading row of personal details, and a day too where the heading names a date of birth", () => {
    const lines = ["Annual statement", "PAN Aadhaar Number Name of Assessee", "PAN# XXXX Asha Kumar", "Date of Birth Mobile Number E-mail Address Address of Assessee", "31/01/1990 # #@# 12 Some Road", "Pune", "Part A", "Name: Asha", "Interest 1,200.00"].map((text) => ({ text }));
    expect(lineModes(lines)).toEqual(["", "", "personal", "", "birth", "birth", "", "personal", ""]);
  });

  it("a heading row reaches only the lines printed right under it, where the lines have their places on the page", () => {
    const at = (y: number, text: string) => ({ y, text, items: [{ fontSize: 9 }] });
    // a page's heading of PAN and name, its values, and lower down the page's first table
    expect(lineModes([at(19, "PAN Name Financial Year"), at(34, "PAN# ASHA KUMAR 2025-26"), at(145, "SR. NO. QUARTER AMOUNT STATUS")])).toEqual(["", "personal", ""]);
    // an address that runs on under the details, a little lower than one line
    expect(lineModes([at(224, "Date of Birth Mobile Number E-mail Address"), at(240, "31/01/1990 # #@#"), at(272, "Flat 4 Some Building"), at(320, "Part B")])).toEqual(["", "birth", "birth", ""]);
    // nothing right under the heading: nothing is masked
    expect(lineModes([at(19, "PAN Name Financial Year"), at(145, "SR. NO. QUARTER AMOUNT STATUS")])).toEqual(["", ""]);
  });

  it("masks a card number printed in groups and leaves an amount and a day alone", () => {
    expect(maskText("4000-1234-5678-9010")).toBe("#");
    expect(maskText("card 4000 1234 5678 9010 used")).toBe("card # used");
    expect(maskText("23,456.70 on 14 Aug 2021")).toBe("23,456.70 on 14 Aug 2021");
  });

  it("masks a PAN run together with digits after it, as a download id prints one", () => {
    expect(maskText("Download ID : ABCDE1234F20260101000001")).toBe("Download ID : PAN##");
    expect(maskText("pan abcde1234f")).toBe("pan PAN#");
    // four letters and five digits is a deductor's TAN, masked as one and not as a PAN
    expect(maskText("Interest from ABCD12345E bank")).toBe("Interest from TAN# bank");
  });

  it("masks a piece that reads as a postal address wherever it is printed, and leaves amounts and lists of words alone", () => {
    expect(isAddress("12,EXAMPLE HIGH ROAD,EXAMPLE NAGAR,SOMECITY,110001,SOMESTATE")).toBe(true);
    expect(isAddress("Example Nagar, Somecity - 600 001, India")).toBe(true);
    expect(isAddress("उदाहरण नगर, 110001, भारत")).toBe(true);
    expect(isAddress("1,23,456")).toBe(false);
    expect(isAddress("12,34,567 and 110001")).toBe(false);
    expect(isAddress("Dividend, interest, and other income")).toBe(false);
    expect(maskPiece("12,EXAMPLE HIGH ROAD,EXAMPLE NAGAR,SOMECITY,110001,SOMESTATE", false)).toBe("[masked]");
    expect(maskPiece("1,23,456", false)).toBe("1,23,456");
  });

  it("reads a Hindi label of a name, an address or a phone as a personal line", () => {
    const lines = ["धारा 143(1) के तहत सूचना", "नाम : उदाहरण नाम", "पता : 12, उदाहरण रोड, उदाहरण नगर", "फोन.: 91-#", "कुल आय 1,00,000"].map((text) => ({ text }));
    expect(lineModes(lines)).toEqual(["", "personal", "personal", "personal", ""]);
  });

  it("takes what a labelled line says is personal out of every other piece of the file: a name word by word, another detail whole", () => {
    const line = (...items: string[]) => ({ text: items.join(" "), items: items.map((str) => ({ str })) });
    const lines = [
      line("PAN", "Aadhaar Number", "Name of Assessee"),
      line("ABCDE1234F", "XXXX XXXX 1234", "ASHA KUMAR"),
      line("SAMPLE"),
      line("Date of Birth", "Mobile Number", "E-mail Address"),
      line("31/01/1990", "9000000000", "asha@example.com"),
      line("Flat 4 Some Building"),
      line("Name", ":", "A K Sample", "Assessment Year", ": 2026-27"),
      line("Address : 4 Other Lane"),
      line("Interest", "1,200.00"),
    ];
    const found = personalValues(lines, lineModes(lines));
    expect(found.words.sort()).toEqual(["ASHA", "KUMAR", "SAMPLE", "Sample", "XXXX"].sort());
    expect(found.whole).toEqual(expect.arrayContaining(["ASHA KUMAR", "31/01/1990", "Flat 4 Some Building", "A K Sample", "4 Other Lane"]));
    // a label is no detail: it stays wherever it is printed
    expect(found.whole).not.toContain("Assessment Year");
    expect(found.whole).not.toContain("Name");
    const scrub = scrubber(found);
    expect(scrub("2 | Q4(Jan-Mar) | 1,02,500 Name Asha Kumar Sample")).toBe("2 | Q4(Jan-Mar) | 1,02,500 Name [masked] [masked]");
    expect(scrub("Received from KUMAR ASHA on 31/01/1990 at flat 4 some building")).toBe("Received from [masked] [masked] on [masked] at [masked]");
    // a name's word goes only where it stands as a word; a value printed whole goes wherever it stands, inside a longer run too
    expect(scrub("Assessment Year 2026-27, Kumaran and Ashas")).toBe("Assessment Year 2026-27, Kumaran and Ashas");
    expect(scrub("SAMPLEX")).toBe("[masked]X");
  });

  it("masks a TAN standing alone and leaves a code that only looks like one alone", () => {
    expect(maskText("1 | ABCD12345E | 2,500 | 250")).toBe("1 | TAN# | 2,500 | 250");
    expect(maskText("TAN: MUMA01234B, section 194A")).toBe("TAN: TAN#, section 194A");
    // an ISIN, an amount and a day have other shapes; a TAN inside a longer run is not a TAN
    expect(maskText("INE002A01018 | 1,00,000.00 | 31/03/2026 | XABCD12345EZ")).toBe("INE002A01018 | 1,00,000.00 | 31/03/2026 | XABCD12345EZ");
  });

  it("reads a name, an address or a phone labelled in the department's older Hindi font as a personal line", () => {
    // the three labels as the file gives them (Latin-1 characters), then a colon or the number itself
    const [name, address, phone] = ["\u00d9\u00e6\u00d7", "\u00c2\u00cc\u00e6", "\u00c8\u00f4\u00d9"];
    const lines = [`\u00cf\u00e6\u00da\u00e6 143(1)`, `${name} : A K SAMPLE`, `${address} : 12 , \u00a9\u00ce\u00e6 \u00da\u00e6\u00f0\u00c7`, `$${phone}\u00d1 91-9000000000`, `\u00b7\u00e9\u00dc \u00a5\u00e6\u00d8 1,00,000`].map((text) => ({ text }));
    expect(lineModes(lines)).toEqual(["", "personal", "personal", "personal", ""]);
    // the name beside that label is taken out of the rest of the file, word by word
    const line = (...items: string[]) => ({ text: items.join(" "), items: items.map((str) => ({ str })) });
    const found = personalValues([line(name, ":", "ASHA KUMAR")], ["personal"]);
    expect(found.words.sort()).toEqual(["ASHA", "KUMAR"]);
  });

  it("finds who signed a letter: the piece printed over the designation", () => {
    const at = (str: string, x: number, width = str.length * 6) => ({ str, x, width });
    const lines = [
      { items: [at("Note: the refund is subject to verification.", 30), at("A SAMPLE", 420)] },
      { items: [at("Addl. Director of Income Tax, CPC", 400)] },
      { items: [at("Mumbai", 430)] },
    ];
    expect(signerNames(lines)).toEqual(["A SAMPLE"]);
    expect(scrubber({ whole: signerNames(lines), words: [] })("Signed by A SAMPLE on 01/01/2026")).toBe("Signed by [masked] on 01/01/2026");
    // nothing over the designation, a figure, a label with a colon or a sentence over it: no name
    expect(signerNames([{ items: [at("Total", 30), at("1,200", 420)] }, { items: [at("Income Tax Officer", 400)] }])).toEqual([]);
    expect(signerNames([{ items: [at("Place: Mumbai", 400)] }, { items: [at("Deputy Commissioner of Income Tax", 400)] }])).toEqual([]);
    expect(signerNames([{ items: [at("This order is passed by the officer named in it", 380)] }, { items: [at("Income Tax Officer", 400)] }])).toEqual([]);
    // the name may stand a blank line higher
    expect(signerNames([{ items: [at("B EXAMPLE", 410)] }, { items: [at("Seal", 30)] }, { items: [at("Assistant Commissioner of Income-tax", 400)] }])).toEqual(["B EXAMPLE"]);
  });

  it("under a table's heading masks only the pieces under a personal column, and only on the table's own rows", () => {
    const row = (y: number, ...items: [string, number, number][]) => ({ text: items.map((i) => i[0]).join(" "), y, items: items.map(([str, x, width]) => ({ str, x, width, fontSize: 9 })) });
    const heading = row(100, ["SR. NO.", 15, 30], ["REMITTEE NAME (PAN)", 54, 100], ["DATE OF REMITTANCE", 243, 90], ["COUNTRY", 432, 40], ["AMOUNT", 717, 60], ["STATUS", 810, 35]);
    const own = row(114, ["1", 15, 5], ["SOME PERSON (ABCDE1234F)", 54, 130], ["12/09/2025", 243, 50], ["AUSTRALIA", 432, 50], ["80,000", 747, 30], ["Active", 810, 30]);
    // the next block's first row: its pieces stand elsewhere, so the heading above does not reach it
    const next = row(139, ["2", 15, 5], ["SFT-016", 54, 40], ["Interest income", 253, 80], ["A BANK LIMITED", 462, 90], ["4", 795, 5], ["12,000", 901, 30]);
    const lines = [heading, own, next];
    expect(isRowOf(heading.items, own.items)).toBe(true);
    expect(isRowOf(heading.items, next.items)).toBe(false);
    expect(lineModes(lines)).toEqual(["", "personal", ""]);
    expect(pieceModes(lines)).toEqual([["", "", "", "", "", ""], ["", "personal", "", "", "", ""], ["", "", "", "", "", ""]]);
    // a name that runs on to a line of its own under its column is still the table's
    const wrapped = row(128, ["PRIVATE LIMITED", 54, 80]);
    expect(pieceModes([heading, own, wrapped])[2]).toEqual(["personal"]);
    // a block of details (personal labels for the most part) is masked line by line, as before
    const block = [row(10, ["PAN", 135, 20], ["Name", 462, 25], ["Assessment Year", 774, 70]), row(25, ["ABCDE1234F", 112, 60], ["ASHA KUMAR", 352, 60], ["2026-27", 784, 40])];
    expect(pieceModes(block)[1]).toEqual(["personal", "personal", "personal"]);
    // lines with no places on the page (a table's row as the import reads it) keep their line's mode
    expect(pieceModes([{ text: "PAN Name of Assessee" }, { text: "ABCDE1234F ASHA KUMAR" }])).toEqual([[], []]);
  });

  it("leaves a file with no personal lines as it is", () => {
    expect(scrubber({ whole: [], words: [] })("Interest 1,200.00")).toBe("Interest 1,200.00");
  });
});
