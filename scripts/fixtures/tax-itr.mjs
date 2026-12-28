// Generates filed income-tax returns as the e-filing portal gives them ("View filed returns" → Download JSON / XML), one a
// form and a generation of its layout, for src/core/taxdocs/itr.ts:
//
//   fixtures/tax/itr_itr1_ay2017_revised.xml  ITR-1, the flat layout, revised: salary with one employer's TDS, exempt interest in the form's own namespace
//   fixtures/tax/itr_itr4_ay2017.xml          ITR-4, presumptive income (44ADA), a TDS row with "TotTDSOnAmtPaid"
//   fixtures/tax/itr_itr4_ay2018_belated.xml  ITR-4 a year on, belated: every part in a default namespace, a house property, a late fee,
//                                             a TDS row with "TaxDeductCreditDtls", tax payable
//   fixtures/tax/itr_itr1_ay2019.xml, _ay2023.json, _ay2025.json; itr_itr4_ay2021.json, _ay2024.json; itr_itr2_ay2021.json;
//   itr_itr3_ay2019.xml, _ay2024.json         each form in more years, so that every one is read in several generations of its layout
//   fixtures/tax/itr_itr2_ay2019.xml          ITR-2 as XML: a table's one row is one element, deductions and the tax computation under the form's own names
//   fixtures/tax/itr_itr3_ay2020.xml          ITR-3 as XML: Schedule 112A with no row, the second quarter of other sources as "Upto15Of9", Schedule FA's bank account
//   fixtures/tax/itr_itr3_ay2022.json         ITR-3 as JSON, the old regime kept ("NewTaxRegime": "N"), Schedule 112A row by row, a speculation loss carried forward
//   fixtures/tax/itr_itr2_ay2023.json         ITR-2 as JSON: a donation, a tax refund's interest, a Schedule TCS row with no amount, Schedule FA
//   fixtures/tax/itr_itr2_ay2024_revised.json the new regime as the rule ("OptOutNewTaxRegime": "N"), revised: Schedule 112A with units and prices, exempt income
//   fixtures/tax/itr_itr2_ay2025_updated.json an updated return (section 139(8A)): Part B-ATI, sales split at 23 Jul 2024 ("_BE" parts), 20% and 12.5% rates,
//                                             a TDS row's section, tax payable
//   fixtures/tax/itr_itr3_ay2026.json         Form 10-IEA questions (old regime chosen this year), deductions only as claimed, a loss brought forward,
//                                             Schedule FA's holdings, Schedule TCS and TDS rows in their latest shape
//
// Every return adds up as a real one does: heads to gross total income, less deductions to total income (rounded to ten),
// taxes paid, and the refund or the amount payable. The tax itself is not worked from the slabs: a flat fifth of the income
// at slab rates stands in for it. All data is synthetic: the holder is "A B SAMPLE", PAN "ABCDE1234F"; payers are "EXAMPLE …".
//
//   node scripts/fixtures/tax-itr.mjs

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "..", "..", "fixtures", "tax");

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const r10 = (n) => Math.round(n / 10) * 10;
const pct = (n, p) => Math.round((n * p) / 100);

// -- Who the return is of: none of this may be read ---------------------------------------------------------------------------

const PAN = "ABCDE1234F";
const personalInfo = () => ({
  AssesseeName: { FirstName: "A B", SurNameOrOrgName: "SAMPLE" },
  PAN,
  Address: { ResidenceNo: "12", RoadOrStreet: "EXAMPLE ROAD", LocalityOrArea: "EXAMPLE AREA", CityOrTownOrDistrict: "EXAMPLE CITY", StateCode: "07", CountryCode: "91", PinCode: 100001, CountryCodeMobile: 91, MobileNo: 9000000001, EmailAddress: "sample@example.com" },
  DOB: "1980-01-01",
  AadhaarCardNo: "900000000001",
});
const verification = (date) => ({ Declaration: { AssesseeVerName: "A B SAMPLE", FatherName: "C SAMPLE", AssesseeVerPAN: PAN }, Capacity: "S", ...(date ? { Date: date, Place: "EXAMPLE CITY" } : {}) });
const bank = (rows) => ({ BankDtlsFlag: "Y", AddtnlBankDetails: rows.map((_, i) => ({ IFSCCode: "EXMP0000001", BankName: "EXAMPLE BANK LIMITED", BankAccountNo: 100000000001 + i, UseForRefund: i === 0 ? "true" : "false" })) });
const creation = (kind, date) => ({ SWVersionNo: "1.0", SWCreatedBy: "SW00000001", [`${kind}CreatedBy`]: "SW00000001", [`${kind}CreationDate`]: date, IntermediaryCity: "EXAMPLE CITY", Digest: "-" });
const formOf = (form, ay) => ({ FormName: `ITR-${form}`, Description: "For individuals and HUFs", AssessmentYear: String(ay), SchemaVer: "Ver1.0", FormVer: "Ver1.0" });

// -- ITR-2 and ITR-3: the schedule layout --------------------------------------------------------------------------------------

const QUARTERS = ["Upto15Of6", "Up16Of6To15Of9", "Up16Of9To15Of12", "Up16Of12To15Of3", "Up16Of3To31Of3"];
const CG_QUARTERS = ["Upto15Of6", "Upto15Of9", "Up16Of9To15Of12", "Up16Of12To15Of3", "Up16Of3To31Of3"];
const range = (keys, amounts = []) => ({ DateRange: Object.fromEntries(keys.map((k, i) => [k, amounts[i] ?? 0])) });

/** A sale's working: what it brought in, what is taken off, the gain. */
const sale = (s) => {
  const total = s.cost + (s.exp ?? 0);
  return { FullConsideration: s.sale, DeductSec48: { AquisitCost: s.cost, ImproveCost: 0, ExpOnTrans: s.exp ?? 0, TotalDedn: total }, BalanceCG: s.sale - total, gain: s.sale - total };
};
const NO_SALE = { sale: 0, cost: 0 };

/** One row of Schedule 112A: `fmv` where the units were bought on or before 31 Jan 2018. */
function row112A(r, split) {
  const lower = r.fmv ? Math.min(r.fmv, r.sale) : 0;
  const taken = Math.max(r.cost, lower);
  return {
    ShareOnOrBefore: r.fmv ? "BE" : "AE",
    ...(split ? { ShareTransferredOnOrBefore: r.before ? "BE" : "AE" } : {}),
    ISINCode: r.isin,
    ShareUnitName: r.name,
    NumSharesUnits: r.units ?? 0,
    SalePricePerShareUnit: r.units ? r.sale / r.units : 0,
    TotSaleValue: r.sale,
    CostAcqWithoutIndx: r.cost,
    AcquisitionCost: taken,
    LTCGBeforelower6and11: lower,
    FairMktValuePerShareunit: r.fmv && r.units ? r.fmv / r.units : 0,
    TotFairMktValueCapAst: r.fmv ?? 0,
    ExpExclCnctTransfer: r.exp ?? 0,
    TotalDeductions: taken + (r.exp ?? 0),
    Balance: r.sale - taken - (r.exp ?? 0),
  };
}

/**
 * A return in the schedule layout from what the year held. `o.layout` names the generation: 2019, 2020 (XML), 2021, 2023,
 * 2024, 2025, 2026 (JSON); assessment year 2022-23 is in the layout of 2021.
 */
function scheduleReturn(o) {
  const L = o.layout;
  const itr2 = o.form === "2";
  const split = L >= 2025; // sales split at 23 Jul 2024
  const stRate = split ? 20 : 15;
  const ltRate = split ? 12.5 : 10;

  // house property
  const hp = o.hp;
  const hpBalance = hp ? hp.alv - hp.taxes : 0;
  const hpIncome = hp ? hpBalance - pct(hpBalance, 30) : 0;

  // business: a profession under section 44ADA, half the receipts; trading without books (a loss, carried forward)
  const profession = o.receipts ? o.receipts / 2 : 0;
  const trading = o.trading ? o.trading.profit - o.trading.expenses : 0;

  // capital gains
  const stt = sale(o.stt ?? NO_SALE); // listed shares, section 111A
  const sttBefore = sale(o.sttBefore ?? NO_SALE); // the part sold before 23 Jul 2024
  const other = sale(o.otherAssets ?? NO_SALE); // at the slab rate
  const rows112A = (o.s112A ?? []).map((r) => row112A(r, split));
  const gain112A = sum(rows112A.map((r) => r.Balance));
  const bonds = sale(o.bonds ?? NO_SALE);
  const st111A = stt.gain + sttBefore.gain;
  const totalST = st111A + other.gain;
  const totalLT = gain112A + bonds.gain;
  const totalCG = totalST + totalLT;

  // other sources
  const os = o.os;
  const dividends = sum(os.dividends);
  const interest = os.savings + os.deposit + (os.refund ?? 0) + (os.others ?? 0);
  const otherIncome = sum((os.rows ?? []).map((r) => r.amount));
  const totalOS = dividends + interest + otherIncome;

  // the computation
  const salary = 0;
  const totalOfHeads = salary + hpIncome + profession + totalCG + totalOS;
  const gross = totalOfHeads;
  const via = o.via ?? {};
  const allowed = Object.fromEntries(Object.entries(via).map(([k, [, a]]) => [k, a]));
  const deductions = sum(Object.values(allowed));
  const totalIncome = r10(gross - deductions);
  const special = st111A + totalLT;
  const aggregate = totalIncome - special;
  const taxNormal = pct(aggregate, 20);
  const taxST = pct(st111A, stRate);
  const taxLT = pct(totalLT, ltRate);
  const taxSpecial = taxST + taxLT;
  const taxOnIncome = taxNormal + taxSpecial;
  const cess = pct(taxOnIncome, 4);
  const liability = taxOnIncome + cess;
  const interestPay = o.interestPay ?? { b: 0, c: 0 };
  const fee = o.lateFee ?? 0;
  const totalInterest = interestPay.b + interestPay.c + fee;
  const aggregateLiability = liability + totalInterest;

  // taxes paid
  const tds2 = o.tds2 ?? [];
  const tds = sum(tds2.map((r) => r.claimed ?? r.tax));
  const tcsRows = o.tcs ?? [];
  const tcs = sum(tcsRows.map((r) => r.claimed));
  const yearEnd = `${o.ay}-03-31`;
  const challans = o.challans ?? [];
  const advance = sum(challans.filter((c) => c.date <= yearEnd).map((c) => c.amount));
  const selfAssessment = sum(challans.filter((c) => c.date > yearEnd).map((c) => c.amount));
  const paid = advance + tds + tcs + selfAssessment;
  const balance = aggregateLiability - paid;

  const form = {};
  form.CreationInfo = creation(L <= 2020 ? "XML" : "JSON", o.created);
  form[`Form_ITR${o.form}`] = formOf(o.form, o.ay);
  form.PartA_GEN1 = { PersonalInfo: personalInfo(), FilingStatus: { ReturnFileSec: o.sec, ...o.status, ResidentialStatus: "RES", ConditionsResStatus: 1, PortugeseCC5A: "N", CompDirectorPrvYrFlg: "N", HeldUnlistedEqShrPrYrFlg: "N" } };
  if (o.sec === 17 || o.sec === 21) Object.assign(form.PartA_GEN1.FilingStatus, { ReceiptNo: "100000000000001", OrigRetFiledDate: o.originalOn });
  if (o.sec === 21) form.PartA_139_8A = { PAN, Name: "A B SAMPLE", AadhaarCardNo: "900000000001", AssessmentYear: String(o.ay), PreviouslyFiledForThisAY: "Y", UpdatedReturnDuringPeriod: "1", ItrFilingDate: o.originalOn };
  if (!itr2) {
    form.PartA_GEN2 = { NatOfBus: { NatureOfBusiness: [{ Code: "21008", TradeName1: "A B SAMPLE" }] }, AuditInfo: { LiableSec44AAflg: "N", AuditReportFurnishDate: "" } };
    form.PARTA_BS = { FundSrc: { PropFund: { PropCap: 1500000, TotPropFund: 1500000 } }, FundApply: { TotFundApply: 1500000 }, NoBooksOfAccBS: { TotSundryDbtAmt: 0, CashBalAmt: 25000 } };
    form.PARTA_PL = {
      CreditsToPL: { BusinessReceipts: 0, TotCreditsToPL: 0 },
      PersumptiveInc44AD: { GrsTrnOverOrReceipt: 0, TotPersumptiveInc44AD: 0 },
      PersumptiveInc44ADA: { GrsReceipt: o.receipts ?? 0, ...(L >= 2024 ? { GrsTrnOverBank44ADA: o.receipts ?? 0 } : {}), TotPersumptiveInc44ADA: profession },
      PersumptiveInc44AE: { TotalPersumptiveInc: 0 },
      TurnverFrmSpecActivity: o.trading?.turnover ?? 0,
      ...(L >= 2021 ? { GrossProfit: o.trading?.profit ?? 0, Expenditure: o.trading?.expenses ?? 0 } : {}),
      NetIncomeFrmSpecActivity: trading,
    };
  }
  if (L >= 2021) form.ScheduleS = { TotalGrossSalary: 0, AllwncExtentExemptUs10: 0, NetSalary: 0, DeductionUS16: 0, DeductionUnderSection16ia: 0, EntertainmntalwncUs16ii: 0, ProfessionalTaxUs16iii: 0, TotIncUnderHeadSalaries: 0 };
  form.ScheduleHP = {
    ...(hp
      ? {
          PropertyDetails: [
            {
              HPSNo: 1,
              AddressDetailWithZipCode: { AddrDetail: "12 EXAMPLE ROAD", CityOrTownOrDistrict: "EXAMPLE CITY", StateCode: 7, CountryCode: 91, PinCode: 100001 },
              PropertyOwner: "SE",
              PropCoOwnedFlg: "NO",
              AsseseeShareProperty: 100,
              ifLetOut: hp.letOut,
              ...(hp.tenant ? { TenantDetails: [{ TenantSNo: 1, NameofTenant: "D E TENANT" }] } : {}),
              Rentdetails: { AnnualLetableValue: hp.alv, RentNotRealized: 0, LocalTaxes: hp.taxes, TotalUnrealizedAndTax: hp.taxes, BalanceALV: hpBalance, AnnualOfPropOwned: hpBalance, ThirtyPercentOfBalance: pct(hpBalance, 30), IntOnBorwCap: 0, TotalDeduct: pct(hpBalance, 30), ArrearsUnrealizedRentRcvd: 0, IncomeOfHP: hpIncome },
            },
          ],
        }
      : {}),
    ...(L >= 2023 ? { PassThroghIncome: 0 } : {}),
    TotalIncomeChargeableUnHP: hpIncome,
  };
  if (!itr2) form.ITR3ScheduleBP = { BusinessIncOthThanSpec: { ProfBfrTaxPL: 0, NetPLAftAdjBusOthThanSpec: profession }, SpecBusinessInc: { NetPLFrmSpecBus: trading, AdjustedPLFrmSpecuBus: trading }, IncChrgUnHdProftGain: profession, BusSetoffCurYr: { TotLossSetOffOnBus: 0, LossRemainSetOffOnBus: trading < 0 ? -trading : 0 } };

  // Schedule CG
  const working = ({ gain, ...rest }) => ({ ...rest, LossSec94of7Or94of8: 0, CapgainonAssets: gain });
  const none = working(sale(NO_SALE));
  const shortTerm = {
    ...(itr2 ? {} : { SlumpSaleInStcg: { FullConsideration: 0, NetWorthOfDivision: 0, CapgainonAssets: 0 } }),
    EquityMFonSTT: split
      ? [
          { MFSectionCode: "1A", EquityMFonSTTDtls_BE: working(sttBefore), EquityMFonSTTDtls: working(stt), TotalCapGainonassets: st111A },
          { MFSectionCode: "5AD1biip", EquityMFonSTTDtls_BE: none, EquityMFonSTTDtls: none, TotalCapGainonassets: 0 },
        ]
      : [
          { MFSectionCode: "1A", EquityMFonSTTDtls: working(stt) },
          { MFSectionCode: "5AD1biip", EquityMFonSTTDtls: none },
        ],
    NRITransacSec48Dtl: { NRItaxSTTPaid: 0, NRItaxSTTNotPaid: 0 },
    NRISecur115AD: working(sale(NO_SALE)),
    SaleOnOtherAssets: { FullValueConsdOthUnqshr: other.FullConsideration, ...working(other) },
    UnutilizedStcgFlag: "X",
    TotalAmtDeemedStcg: 0,
    PassThrIncNatureSTCG: 0,
    TotalAmtNotTaxUsDTAAStcg: 0,
    TotalAmtTaxUsDTAAStcg: 0,
    TotalSTCG: totalST,
  };
  if (L <= 2020) shortTerm.EquityMFonSTT = shortTerm.EquityMFonSTT[0]; // one element, with its code
  const equity112A = split
    ? { BalanceCGTransferBE: sum(rows112A.filter((r) => r.ShareTransferredOnOrBefore === "BE").map((r) => r.Balance)), BalanceCGTransferAE: sum(rows112A.filter((r) => r.ShareTransferredOnOrBefore === "AE").map((r) => r.Balance)), BalanceCG: gain112A, DeductionUs54FBE: 0, DeductionUs54FAE: 0, DeductionUs54F: 0, CapgainonAssets: gain112A }
    : { BalanceCG: gain112A, DeductionUs54F: 0, CapgainonAssets: gain112A };
  const ltBlock = ({ gain, ...rest }) => ({ ...rest, DeductionUs54F: 0, CapgainonAssets: gain });
  const longTerm = {
    SaleofBondsDebntr: ltBlock(bonds),
    Proviso112Applicable: split
      ? [{ Proviso112SectionCode: "22", Proviso112Applicabledtls_BE: ltBlock(sale(NO_SALE)), Proviso112Applicabledtls: ltBlock(sale(NO_SALE)), CapgainonAssets: 0 }]
      : [
          { Proviso112SectionCode: "22", Proviso112Applicabledtls: ltBlock(sale(NO_SALE)) },
          { Proviso112SectionCode: "5ACA1b", Proviso112Applicabledtls: ltBlock(sale(NO_SALE)) },
        ],
    SaleOfEquityShareUs112A: equity112A,
    NRIProvisoSec48: { LTCGWithoutBenefit: 0, DeductionUs54F: 0, BalanceCG: 0 },
    NRISaleOfEquityShareUs112A: { BalanceCG: 0, DeductionUs54F: 0, CapgainonAssets: 0 },
    NRISaleofForeignAsset: { SaleonSpecAsset: 0, DednSpecAssetus115: 0, BalonSpeciAsset: 0 },
    ...(split ? { SaleofAssetNADtls: { SaleofAssetNA_BE: ltBlock(sale(NO_SALE)), SaleofAssetNA: ltBlock(sale(NO_SALE)), TotalCapgainonAssets: 0 } } : { SaleofAssetNA: ltBlock(sale(NO_SALE)) }),
    UnutilizedLtcgFlag: "X",
    TotalAmtDeemedLtcg: 0,
    PassThrIncNatureLTCG: 0,
    TotalAmtNotTaxUsDTAALtcg: 0,
    TotalAmtTaxUsDTAALtcg: 0,
    TotalLTCG: totalLT,
  };
  const stKey = `InStcg${stRate}Per`;
  const ltKey = `InLtcg${String(ltRate).replace(".", "_")}Per`;
  const stUnder = `ShortTermUnder${stRate}Per`;
  const ltUnder = `LongTermUnder${String(ltRate).replace(".", "_")}Per`;
  const quarterly = (total) => (total ? [0, total - Math.floor(total / 2), 0, Math.floor(total / 2), 0] : []);
  form.ScheduleCGFor23 = {
    ShortTermCapGainFor23: shortTerm,
    LongTermCapGain23: longTerm,
    ...(L >= 2023 ? { SumOfCGIncm: totalST + totalLT } : {}),
    TotScheduleCGFor23: totalCG,
    DeducClaimInfo: { TotDeductClaim: 0 },
    CurrYrLosses: {
      InLossSetOff: { [`StclSetoff${stRate}Per`]: 0, StclSetoffAppRate: 0, [`LtclSetOff${String(ltRate).replace(".", "_")}Per`]: 0 },
      [stKey]: { CurrYearIncome: st111A, StclSetoffAppRate: 0, CurrYrCapGain: st111A },
      InStcgAppRate: { CurrYearIncome: other.gain, [`StclSetoff${stRate}Per`]: 0, CurrYrCapGain: other.gain },
      [ltKey]: { CurrYearIncome: totalLT, StclSetoffAppRate: 0, CurrYrCapGain: totalLT },
      TotLossSetOff: { [`StclSetoff${stRate}Per`]: 0, StclSetoffAppRate: 0 },
      LossRemainSetOff: { [`StclSetoff${stRate}Per`]: 0, StclSetoffAppRate: 0 },
    },
    AccruOrRecOfCG: {
      [stUnder]: range(CG_QUARTERS, quarterly(st111A)),
      ShortTermUnderAppRate: range(CG_QUARTERS, quarterly(other.gain)),
      [ltUnder]: range(CG_QUARTERS, quarterly(totalLT)),
    },
  };
  if (L >= 2020 && o.s112A) {
    const of = (k) => sum(rows112A.map((r) => r[k]));
    form.Schedule112A = {
      ...(rows112A.length ? { Schedule112ADtls: rows112A } : {}),
      SaleValue112A: of("TotSaleValue"),
      CostAcqWithoutIndx112A: of("CostAcqWithoutIndx"),
      AcquisitionCost112A: of("AcquisitionCost"),
      LTCGBeforelowerB1B2112A: of("LTCGBeforelower6and11"),
      FairMktValueCapAst112A: of("TotFairMktValueCapAst"),
      ExpExclCnctTransfer112A: of("ExpExclCnctTransfer"),
      Deductions112A: of("TotalDeductions"),
      Balance112A: gain112A,
      ...(split ? { Balance112ABE: equity112A.BalanceCGTransferBE, Balance112AAE: equity112A.BalanceCGTransferAE, TotalBalance112A: gain112A } : {}),
    };
  }
  if (L >= 2021 && o.s115AD) form.Schedule115AD = { SaleValue115AD: 0, CostAcqWithoutIndx115AD: 0, AcquisitionCost115AD: 0, LTCGBeforelowerB1B2115AD: 0, FairMktValueCapAst115AD: 0, ExpExclCnctTransfer115AD: 0, Deductions115AD: 0, Balance115AD: 0 };

  // Schedule OS
  const osQuarters = L === 2020 ? CG_QUARTERS : QUARTERS;
  form.ScheduleOS = {
    IncOthThanOwnRaceHorse: {
      GrossIncChrgblTaxAtAppRate: totalOS,
      DividendGross: dividends,
      ...(L >= 2021 ? { DividendOthThan22e: dividends, Dividend22e: 0 } : {}),
      InterestGross: interest,
      IntrstFrmSavingBank: os.savings,
      IntrstFrmTermDeposit: os.deposit,
      IntrstFrmIncmTaxRefund: os.refund ?? 0,
      NatofPassThrghIncome: 0,
      IntrstFrmOthers: os.others ?? 0,
      RentFromMachPlantBldgs: 0,
      FamilyPension: 0,
      AnyOtherIncome: otherIncome,
      ...(os.rows ? { OthersInc: { OthersIncDtls: os.rows.map((r) => ({ OthNatOfInc: r.nature, OthAmount: r.amount })) } } : {}),
      IncChargeableSpecialRates: 0,
      OthersGross: 0,
      Deductions: { Expenses: 0, ...(L >= 2021 ? { UsrIntExp57: 0, IntExp57: 0 } : {}), DeductionUs57iia: 0, Depreciation: 0, TotDeductions: 0 },
      BalanceNoRaceHorse: totalOS,
    },
    TotOthSrcNoRaceHorse: totalOS,
    IncFromOwnHorse: { Receipts: 0, DeductSec57: 0, BalanceOwnRaceHorse: 0 },
    IncChargeable: totalOS,
    DividendIncUs115BBDA: range(osQuarters, os.dividends),
    IncFrmLottery: range(osQuarters),
  };

  // losses
  const head = (income) => ({ IncCYLA: { IncOfCurYrUnderThatHead: income, HPlossCurYrSetoff: 0, IncOfCurYrAfterSetOff: income } });
  form.ScheduleCYLA = {
    Salary: head(0),
    HP: head(hpIncome),
    ...(itr2 ? {} : { BusProfExclSpecProf: head(profession) }),
    [`STCG${stRate}Per`]: head(st111A),
    OthSrcExclRaceHorse: head(totalOS),
    TotalCurYr: { TotHPlossCurYr: 0, TotOthSrcLossNoRaceHorse: 0 },
    TotalLossSetOff: { TotHPlossCurYrSetoff: 0, TotOthSrcLossNoRaceHorseSetoff: 0 },
    LossRemAftSetOff: { BalHPlossCurYrAftSetoff: 0, BalOthSrcLossNoRaceHorseAftSetoff: 0 },
  };
  const after = (income) => ({ IncBFLA: { IncOfCurYrUndHeadFromCYLA: income, BFlossPrevYrUndSameHeadSetoff: 0, IncOfCurYrAfterSetOffBFLosses: income } });
  form.ScheduleBFLA = { Salary: after(0), HP: after(hpIncome), [`STCG${stRate}Per`]: after(st111A), OthSrcExclRaceHorse: after(totalOS), TotalBFLossSetOff: { TotBFLossSetoff: 0 }, IncomeOfCurrYrAftCYLABFLA: gross };
  const carried = (trade) => ({ LossSummaryDetail: { TotalHPPTILossCF: 0, ...(itr2 ? {} : { BusLossOthThanSpecLossCF: 0, LossFrmSpecBusCF: trade, LossFrmSpecifiedBusCF: 0 }), TotalSTCGPTILossCF: 0, TotalLTCGPTILossCF: 0, OthSrcLossRaceHorseCF: 0 } });
  const lossNow = trading < 0 ? -trading : 0;
  const before = o.lossBroughtForward; // of the assessment year `before.ay`, whose return was filed on `before.filedOn`
  const lossBefore = before?.amount ?? 0;
  if (L >= 2021) {
    form.ScheduleCFL = {
      ...(lossBefore ? { [`LossCFCurrentAssmntYear${before.ay}`]: { CarryFwdLossDetail: { DateOfFiling: before.filedOn, LossFrmSpecBusCF: lossBefore } } } : {}),
      TotalOfBFLossesEarlierYrs: carried(lossBefore),
      AdjTotBFLossInBFLA: carried(0),
      CurrentAYloss: carried(lossNow),
      TotalLossCFSummary: carried(lossBefore + lossNow),
    };
  }

  // deductions: what was typed, and what the return allows
  if (!itr2) form.ScheduleAMT = { TotalIncItemPartBTI: totalIncome, AdjustedUnderSec115JC: totalIncome, TaxPayableUnderSec115JC: 0 };
  const sections = (pick) => Object.fromEntries(Object.entries(via).map(([k, v]) => [k, v[pick]]));
  const claimed = sum(Object.values(via).map(([u]) => u));
  form.ScheduleVIA = {
    ...(L >= 2021 ? { UsrDeductUndChapVIA: { ...sections(0), TotPartBchapterVIA: claimed, TotalChapVIADeductions: claimed } } : {}),
    DeductUndChapVIA: L >= 2026 ? { TotPartBchapterVIA: deductions, TotPartCchapterVIA: 0, TotPartCAandDchapterVIA: 0, TotalChapVIADeductions: deductions } : { ...sections(1), TotPartBchapterVIA: deductions, TotPartCchapterVIA: 0, TotPartCAandDchapterVIA: 0, TotalChapVIADeductions: deductions },
  };
  if (via.Section80G) form.Schedule80G = { Don100Percent: { DoneeWithPan: [{ DoneeWithPanName: "EXAMPLE RELIEF FUND", DoneePAN: "AAATE1234F", AddressDetail: { AddrDetail: "1 EXAMPLE STREET", CityOrTownOrDistrict: "EXAMPLE CITY", StateCode: "07", PinCode: 100002 }, DonationAmtCash: 0, DonationAmtOtherMode: via.Section80G[0], DonationAmt: via.Section80G[0], EligibleDonationAmt: via.Section80G[1] }], TotDon100Percent: via.Section80G[0], TotEligibleDon100Percent: via.Section80G[1] }, TotalDonationsUs80G: via.Section80G[0], TotalEligibleDonationsUs80G: via.Section80G[1] };
  if (L >= 2020 || special) {
    const rows = [
      { SecCode: "1A", SplRatePercent: stRate, SplRateInc: st111A, SplRateIncTax: taxST },
      { SecCode: "2A", SplRatePercent: ltRate, SplRateInc: totalLT, SplRateIncTax: taxLT },
      { SecCode: "1", SplRatePercent: 1, SplRateInc: 0, SplRateIncTax: 0 },
    ];
    form.ScheduleSI = { SplCodeRateTax: rows, TotSplRateInc: special, TotSplRateIncTax: taxSpecial };
  }
  if (o.exempt !== undefined) form.ScheduleEI = { InterestInc: o.exempt, GrossAgriRecpt: 0, ExpIncAgri: 0, UnabAgriLossPrev8: 0, NetAgriIncOrOthrIncRule7: 0, Others: 0, PassThrIncNotChrgblTax: 0, TotalExemptInc: o.exempt };
  if (o.fa) form.ScheduleFA = o.fa;

  // Part B-TI
  const capGain = {
    ShortTerm: { [`ShortTerm${stRate}Per`]: st111A, ShortTerm30Per: 0, ShortTermAppRate: other.gain, ShortTermSplRateDTAA: 0, TotalShortTerm: totalST },
    LongTerm: { [`LongTerm${String(ltRate).replace(".", "_")}Per`]: totalLT, LongTerm20Per: 0, LongTermSplRateDTAA: 0, TotalLongTerm: totalLT },
    ...(L >= 2023 ? { ShortTermLongTermTotal: totalST + totalLT } : {}),
    TotalCapGains: totalCG,
  };
  form["PartB-TI"] = {
    Salaries: salary,
    IncomeFromHP: hpIncome,
    ...(itr2 ? {} : { ProfBusGain: { ProfGainNoSpecBus: profession, ProfGainSpecBus: 0, ProfGainSpecifiedBus: 0, ProfIncome115BBF: 0, TotProfBusGain: profession } }),
    CapGain: capGain,
    IncFromOS: { OtherSrcThanOwnRaceHorse: totalOS, IncChargblSplRate: 0, FromOwnRaceHorse: 0, TotIncFromOS: totalOS },
    TotalTI: totalOfHeads,
    CurrentYearLoss: 0,
    BalanceAfterSetoffLosses: totalOfHeads,
    BroughtFwdLossesSetoff: 0,
    GrossTotalIncome: gross,
    IncChargeTaxSplRate111A112: special,
    ...(itr2 ? { DeductionsUnderScheduleVIA: deductions } : { DeductionsUndSchVIADtl: { PartBchapterVIA: deductions, PartCchapterVIA: 0, TotDeductUndSchVIA: deductions }, DeductionsUnder10Aor10AA: 0 }),
    TotalIncome: totalIncome,
    IncChargeableTaxSplRates: special,
    NetAgricultureIncomeOrOtherIncomeForRate: 0,
    AggregateIncome: aggregate,
    LossesOfCurrentYearCarriedFwd: lossNow,
    DeemedIncomeUs115JC: o.deemed ?? 0,
  };

  // Part B-TTI
  const onIncome = { TaxAtNormalRatesOnAggrInc: taxNormal, TaxAtSpecialRates: taxSpecial, RebateOnAgriInc: 0, TaxPayableOnTotInc: taxOnIncome };
  const afterRebate = { Rebate87A: 0, TaxPayableOnRebate: taxOnIncome, Surcharge25ofSI: 0, SurchargeOnAboveCrore: 0, TotalSurcharge: 0, EducationCess: cess, GrossTaxLiability: liability };
  const deemedTax = { TaxDeemedTISec115JC: 0, SurchargeOnAboveCrore: 0, EducationCess: 0, TotalTax: 0 };
  form.PartB_TTI = {
    ...(itr2 ? { TaxPayDeemedTotIncUs115JC: 0, Surcharge: 0, HealthEduCess: 0, TotalTaxPayablDeemedTotInc: 0 } : {}),
    ComputationOfTaxLiability: {
      ...(itr2 ? { TaxPayableOnTI: onIncome, ...afterRebate } : { TaxPayableOnDeemedTI: deemedTax, TaxPayableOnTI: { ...onIncome, ...afterRebate } }),
      GrossTaxPayable: liability,
      ...(L >= 2021 ? { GrossTaxPay: { TaxInc17: liability, TaxDeferred17: 0 } } : {}),
      CreditUS115JD: 0,
      TaxPayAfterCreditUs115JD: liability,
      TaxRelief: { Section89: 0, Section90: 0, Section91: 0, TotTaxRelief: 0 },
      NetTaxLiability: liability,
      IntrstPay: { IntrstPayUs234A: 0, IntrstPayUs234B: interestPay.b, IntrstPayUs234C: interestPay.c, LateFilingFee234F: fee, ...(L >= 2026 ? { FeeFurnish234I: 0 } : {}), TotalIntrstPay: totalInterest },
      AggregateTaxInterestLiability: aggregateLiability,
    },
    TaxPaid: { TaxesPaid: { AdvanceTax: advance, TDS: tds, TCS: tcs, SelfAssessmentTax: selfAssessment, TotalTaxesPaid: paid }, BalTaxPayable: balance > 0 ? r10(balance) : 0 },
    Refund: { RefundDue: balance < 0 ? r10(-balance) : 0, BankAccountDtls: bank([1, 2]) },
    AssetOutIndiaFlag: o.fa ? "YES" : "NO",
  };

  // tax paid, deducted and collected
  if (L >= 2021) form.ScheduleIT = { ...(challans.length ? { TaxPayment: challans.map((c, i) => ({ BSRCode: "0999001", DateDep: c.date, SrlNoOfChaln: 77001 + i, Amt: c.amount })) } : {}), TotalTaxPayments: advance + selfAssessment };
  if (o.tds2) {
    form.ScheduleTDS2 = {
      ...(tds2.length
        ? {
            TDSOthThanSalaryDtls: tds2.map((r, i) => ({
              TDSCreditName: "S",
              TANOfDeductor: `EXMP${10001 + i}D`,
              ...(L >= 2026 ? { BroughtFwdTDSAmt: 0 } : {}),
              ...(L >= 2025 ? { TDSSection: r.section } : {}),
              TaxDeductCreditDtls: { TaxDeductedOwnHands: r.tax, TaxClaimedOwnHands: r.claimed ?? r.tax },
              GrossAmount: r.gross,
              HeadOfIncome: r.head,
              AmtCarriedFwd: r.tax - (r.claimed ?? r.tax),
            })),
          }
        : {}),
      TotalTDSonOthThanSals: tds,
    };
  }
  if (o.tds3) form.ScheduleTDS3 = { TotalTDS3OnOthThanSal: 0 };
  if (o.tcs) {
    form.ScheduleTCS = {
      ...(tcsRows.length
        ? { TCS: tcsRows.map((r, i) => (L >= 2026 ? { TCSCreditOwner: 1, EmployerOrDeductorOrCollectTAN: `EXMP${20001 + i}C`, TCSCurrFYDtls: { TCSAmtCollOwnHand: r.collected }, TCSClaimedThisYearDtls: { TCSAmtCollOwnHand: r.claimed }, AmtCarriedFwd: r.collected - r.claimed } : { TCSCreditOwner: 1, EmployerOrDeductorOrCollectTAN: `EXMP${20001 + i}C`, AmtCarriedFwd: 0 })) }
        : {}),
      TotalSchTCS: tcs,
    };
  }
  if (o.updated) {
    const more = o.updated;
    const additional = pct(more.payable, 25); // filed within twelve months of the assessment year's end
    form["PartB-ATI"] = {
      HeadOfInc: { Salaries: 0, IncomeFromHP: 0, IncomeFromBP: 0, IncomeFromCG: 0, IncomeFromOS: 0, Total: 0 },
      LatestTotInc: more.before,
      UpdatedTotInc: totalIncome,
      AmtPayable: more.payable,
      AmtRefundable: 0,
      FeeIncUS234F: 0,
      AggrLiabilityNoRefund: more.payable,
      AddtnlIncTax: additional,
      NetPayable: more.payable + additional,
      TaxUS140B: more.payable + additional,
      TaxDue10_11: 0,
      ScheduleIT1: { TaxPayment1: { TaxPayments: [{ slno: 1, BSRCode: "0999002", DateDep: more.paidOn, SrlNoOfChaln: 77101, Amt: more.payable + additional }] }, Total: more.payable + additional },
      ReleifUS89: 0,
    };
  }
  form.Verification = verification(o.verified);
  return { [`ITR${o.form}`]: form };
}

// -- ITR-1 and ITR-4: the flat layout -----------------------------------------------------------------------------------------

function flatReturn(o) {
  const itr1 = o.form === "1";
  const L = o.layout;
  const hp = o.hp;
  const hpAnnual = hp ? hp.rent - hp.taxes : 0;
  const hpIncome = hp ? hpAnnual - pct(hpAnnual, 30) : 0;
  const business = o.receipts ? o.receipts / 2 : 0;
  const gross = (o.salary ?? 0) + hpIncome + business + o.otherSources;
  const via = o.via ?? {};
  const allowed = Object.fromEntries(Object.entries(via).map(([k, [, a]]) => [k, a]));
  const deductions = sum(Object.values(allowed));
  const totalIncome = r10(gross - deductions);
  const tax = pct(totalIncome, 10);
  const cess = pct(tax, o.ay >= 2019 ? 4 : 3);
  const liability = tax + cess;
  const fee = o.lateFee ?? 0;
  const withInterest = liability + fee;
  const tds = sum((o.tdsSalary ?? []).map((r) => r.tax)) + sum((o.tdsOther ?? []).map((r) => r.claimed ?? r.tax));
  const balance = withInterest - tds;
  const usr = Object.fromEntries(Object.entries(via).map(([k, [u]]) => [k, u]));

  const form = {};
  form.CreationInfo = creation(o.ay >= 2021 ? "JSON" : "XML", o.created);
  form[`Form_ITR${o.form}`] = formOf(o.form, o.ay);
  form.PersonalInfo = personalInfo();
  form.FilingStatus = { ReturnFileSec: o.sec, ReturnType: o.sec === 17 ? "R" : "O", ...(o.sec === 17 ? { ReceiptNo: "100000000000002", OrigRetFiledDate: o.originalOn } : {}), ...o.status, ResidentialStatus: "RES", TaxStatus: balance > 0 ? "TP" : "TR", PortugeseCC5A: "N" };
  form[itr1 ? "ITR1_IncomeDeductions" : "IncomeDeductions"] = {
    ...(itr1 ? {} : { IncomeFromBusinessProf: business }),
    ...(L >= 2018 ? { Salary: 0, AlwnsNotExempt: 0, PerquisitesValue: 0, ProfitsInSalary: 0, DeductionUs16: 0 } : {}),
    IncomeFromSal: o.salary ?? 0,
    ...(L >= 2018 ? { TypeOfHP: hp ? "L" : "", GrossRentReceived: hp?.rent ?? 0, TaxPaidlocalAuth: hp?.taxes ?? 0, AnnualValue: hpAnnual, AnnualValue30Percent: pct(hpAnnual, 30), InterestPayable: 0 } : {}),
    TotalIncomeOfHP: hpIncome,
    IncomeOthSrc: o.otherSources,
    GrossTotIncome: gross,
    UsrDeductUndChapVIA: { ...usr, TotalChapVIADeductions: sum(Object.values(usr)) },
    DeductUndChapVIA: { ...allowed, TotalChapVIADeductions: deductions },
    TotalIncome: totalIncome,
  };
  form[itr1 ? "ITR1_TaxComputation" : "TaxComputation"] = {
    TotalTaxPayable: tax,
    Rebate87A: 0,
    TaxPayableOnRebate: tax,
    SurchargeOnAboveCrore: 0,
    EducationCess: cess,
    GrossTaxLiability: liability,
    Section89: 0,
    NetTaxLiability: liability,
    ...(L <= 2017 ? { TotalIntrstPay: fee } : {}),
    IntrstPay: { IntrstPayUs234A: 0, IntrstPayUs234B: 0, IntrstPayUs234C: 0, ...(L >= 2018 ? { LateFilingFee234F: fee } : {}) },
    TotTaxPlusIntrstPay: withInterest,
  };
  form.TaxPaid = { TaxesPaid: { AdvanceTax: 0, TDS: tds, TCS: 0, SelfAssessmentTax: 0, TotalTaxesPaid: tds }, BalTaxPayable: balance > 0 ? r10(balance) : 0 };
  form.Refund = { RefundDue: balance < 0 ? r10(-balance) : 0, BankAccountDtls: { BankDtlsFlag: "Y", PriBankDetails: { IFSCCode: "EXMP0000001", BankName: "EXAMPLE BANK LIMITED", BankAccountNo: 100000000001 } } };
  if (via.Section80G) form.Schedule80G = { Don100Percent: { DoneeWithPan: { DoneeWithPanName: "EXAMPLE RELIEF FUND", DoneePAN: "AAATE1234F", AddressDetail: { AddrDetail: "1 EXAMPLE STREET", CityOrTownOrDistrict: "EXAMPLE CITY", StateCode: "07", PinCode: 100002 }, DonationAmt: via.Section80G[0], EligibleDonationAmt: via.Section80G[1] }, TotDon100Percent: via.Section80G[0] }, TotalDonationsUs80G: via.Section80G[0], TotalEligibleDonationsUs80G: via.Section80G[1] };
  if (o.tdsSalary) form.TDSonSalaries = { TDSonSalary: o.tdsSalary.map((r) => ({ EmployerOrDeductorOrCollectDetl: { TAN: "EXMP30001E", EmployerOrDeductorOrCollecterName: r.employer }, IncChrgSal: r.income, TotalTDSSal: r.tax })), TotalTDSonSalaries: sum(o.tdsSalary.map((r) => r.tax)) };
  if (o.exempt !== undefined) form.TaxExmpIntInc = o.exempt;
  form.Verification = { ...verification(o.verified), ...(itr1 ? { Capacity: undefined } : {}) };
  if (!itr1) {
    form.NatOfBus = { Code: "0607", TradeName1: "A B SAMPLE" };
    form.ScheduleBP = {
      ...(L <= 2017 ? { PersumptiveInc44AD: { GrsTrnOverBank: 0, GrsTrnOverAnyOthMode: 0, PersumptiveInc44AD6Per: 0, PersumptiveInc44AD8Per: 0, TotPersumptiveInc44AD: 0 } } : {}),
      PersumptiveInc44ADA: { GrsReceipt: o.receipts, TotPersumptiveInc44ADA: business },
      PersumptiveInc44AE: { ...(L <= 2017 ? { TotPersumInc44AE: 0, SalInterestByFirm: 0, TotalPersumptiveInc: 0 } : {}), IncChargeableUnderBus: business },
      ...(L <= 2017 ? { NoBooksOfAccBS: { TotSundryDbtAmt: 0, TotSundryCrdAmt: 0, TotStkInTradAmt: 0, CashBalAmt: 0 } } : { TotalTurnoverGrsRcptGSTIN: 0, FinanclPartclrOfBusiness: { SundryCreditors: 0, TotCapLiabilities: 0, Inventories: 0, SundryDebtors: 0, CashInHand: 42000, TotalAssets: 42000 } }),
    };
    form.TDSonOthThanSals = {
      TDSonOthThanSal: (o.tdsOther ?? []).map((r, i) => ({
        ...(L >= 2018 ? { TDSCreditName: "S" } : {}),
        EmployerOrDeductorOrCollectDetl: { TAN: `EXMP${40001 + i}P`, EmployerOrDeductorOrCollecterName: r.payer },
        DeductedYr: o.ay - 1,
        RcptDtls26AS: r.receipt,
        ...(L >= 2018 ? { TaxDeductCreditDtls: { TaxDeductedOwnHands: r.tax, TaxCreditedOwnHands: r.claimed ?? r.tax } } : { TotTDSOnAmtPaid: r.tax, ClaimOutOfTotTDSOnAmtPaid: r.claimed ?? r.tax }),
      })),
      TotalTDSonOthThanSals: sum((o.tdsOther ?? []).map((r) => r.claimed ?? r.tax)),
    };
    if (L <= 2017) form.TotalHeavyVehcl = 0;
  }
  return { [`ITR${o.form}`]: form };
}

// -- Writing ------------------------------------------------------------------------------------------------------------------

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The tree as the department's XML: the root in the "main" namespace, the form's element in the form's own, every part in
 * the "master" namespace (by prefix, or as the default namespace when `prefix` is ""); a table's rows are elements of one
 * name; `inFormNs` lists the parts the form's own namespace holds.
 */
function toXml(tree, { prefix = "ITRForm", inFormNs = [], standalone = false } = {}) {
  const [formKey, form] = Object.entries(tree)[0];
  const formPrefix = `${formKey}FORM`;
  const p = prefix ? `${prefix}:` : "";
  const out = [];
  const write = (name, v, depth, own) => {
    if (v === undefined) return;
    const pad = "  ".repeat(depth);
    const tag = `${own ?? p}${name}`;
    if (Array.isArray(v)) for (const row of v) write(name, row, depth, own);
    else if (v !== null && typeof v === "object") {
      out.push(`${pad}<${tag}>`);
      for (const [k, x] of Object.entries(v)) write(k, x, depth + 1);
      out.push(`${pad}</${tag}>`);
    } else out.push(`${pad}<${tag}>${esc(v)}</${tag}>`);
  };
  out.push(`<?xml version="1.0" encoding="UTF-8"${standalone ? ' standalone="no"' : ""}?>`);
  out.push(`<ITRETURN:ITR xmlns:ITRETURN="http://incometaxindiaefiling.gov.in/main" xmlns:${formPrefix}="http://incometaxindiaefiling.gov.in/${formKey}" ${prefix ? `xmlns:${prefix}` : "xmlns"}="http://incometaxindiaefiling.gov.in/master" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`);
  out.push(`  <${formPrefix}:${formKey}>`);
  for (const [k, v] of Object.entries(form)) write(k, v, 2, inFormNs.includes(k) ? `${formPrefix}:` : undefined);
  out.push(`  </${formPrefix}:${formKey}>`);
  out.push("</ITRETURN:ITR>");
  return out.join("\n") + "\n";
}

const json = (name, tree) => writeFileSync(join(dir, name), JSON.stringify({ ITR: tree }, null, 1) + "\n");
const xml = (name, tree, options) => writeFileSync(join(dir, name), toXml(tree, options));

// -- The returns --------------------------------------------------------------------------------------------------------------

xml(
  "itr_itr1_ay2017_revised.xml",
  flatReturn({ form: "1", layout: 2017, ay: 2017, sec: 17, originalOn: "2017-06-19", created: "2017-10-23", verified: "2017-10-23", salary: 684000, otherSources: 5236, exempt: 1830, via: { Section80C: [150000, 150000], Section80CCD1B: [20000, 20000], Section80TTA: [5236, 5236] }, tdsSalary: [{ employer: "EXAMPLE SOFTWARE PRIVATE LIMITED", income: 684000, tax: 58900 }] }),
  { inFormNs: ["TaxExmpIntInc"] },
);

xml(
  "itr_itr4_ay2017.xml",
  flatReturn({ form: "4", layout: 2017, ay: 2017, sec: 11, created: "2017-07-14", verified: "2017-07-14", receipts: 1240000, otherSources: 8412, exempt: 2200, via: { Section80C: [150000, 150000], Section80TTA: [8412, 8412] }, tdsOther: [{ payer: "EXAMPLE CONSULTING LLP", receipt: 1240000, tax: 124000 }] }),
  { inFormNs: ["TaxExmpIntInc"] },
);

xml(
  "itr_itr4_ay2018_belated.xml",
  flatReturn({ form: "4", layout: 2018, ay: 2018, sec: 12, created: "2018-12-17", verified: "2018-12-17", receipts: 2100000, hp: { rent: 180000, taxes: 6000 }, otherSources: 14326, lateFee: 5000, via: { Section80C: [150000, 150000], Section80G: [10000, 5000], Section80TTA: [12326, 10000] }, tdsOther: [{ payer: "EXAMPLE CONSULTING LLP", receipt: 900000, tax: 90000, claimed: 90000 }] }),
  { prefix: "", standalone: true },
);

xml(
  "itr_itr2_ay2019.xml",
  scheduleReturn({
    form: "2",
    layout: 2019,
    ay: 2019,
    sec: 11,
    status: {},
    created: "2019-07-16",
    hp: { alv: 228000, taxes: 8000, letOut: "Y", tenant: true },
    stt: { sale: 184000, cost: 151000, exp: 400 },
    os: { savings: 9120, deposit: 61500, dividends: [0, 0, 0, 0, 0] },
    via: { Section80C: [120000, 120000], Section80D: [18000, 18000], Section80TTA: [9120, 9120] },
    exempt: 4200,
    tds2: [{ gross: 61500, tax: 6150, head: "OS" }],
  }),
  { standalone: true },
);

xml(
  "itr_itr3_ay2020.xml",
  scheduleReturn({
    form: "3",
    layout: 2020,
    ay: 2020,
    sec: 11,
    status: {},
    created: "2020-12-19",
    hp: { alv: 216000, taxes: 6000, letOut: "Y" },
    receipts: 2400000,
    otherAssets: { sale: 310000, cost: 262000 },
    s112A: [],
    os: { savings: 11240, deposit: 46800, others: 3120, dividends: [] },
    via: { Section80C: [150000, 150000], Section80G: [12000, 6000], Section80TTA: [11240, 10000] },
    tds2: [{ gross: 1200000, tax: 120000, head: "BP" }],
    fa: { DetailsForiegnBank: { CountryName: "EXAMPLELAND", CountryCode: "2", Bankname: "EXAMPLE OVERSEAS BANK", AddressOfBank: "1 EXAMPLE STREET", ZipCode: "100003", ForeignAccountNumber: "000-100003-1", OwnerStatus: "OWNER", AccOpenDate: "2015-06-01", PeakBalanceDuringYear: 412000, ClosingBalance: 388000, IntrstAccured: 24 } },
  }),
);

const LOSS_2022 = { ay: 2022, amount: 71400, filedOn: "2022-07-23" };

json(
  "itr_itr3_ay2022.json",
  scheduleReturn({
    form: "3",
    layout: 2021,
    ay: 2022,
    sec: 11,
    status: { NewTaxRegime: "N", OptingNewTaxRegime: 2 },
    created: LOSS_2022.filedOn,
    hp: { alv: 240000, taxes: 12000, letOut: "Y", tenant: true },
    receipts: 3000000,
    trading: { turnover: 184000, profit: -62000, expenses: 9400 },
    stt: { sale: 520000, cost: 441000, exp: 900 },
    otherAssets: { sale: 96000, cost: 90500 },
    s112A: [
      { isin: "INE000A01001", name: "EXAMPLE INDUSTRIES LIMITED", sale: 250000, cost: 180000 },
      { isin: "INE000B01002", name: "EXAMPLE BANK LIMITED", sale: 140000, cost: 90000.5, fmv: 120000, exp: 300 },
      { isin: "INF000C01003", name: "EXAMPLE EQUITY FUND - DIRECT GROWTH", sale: 60000, cost: 72000 },
    ],
    s115AD: true,
    os: { savings: 14260, deposit: 82400, dividends: [3200, 0, 5100, 0, 1800] },
    via: { Section80C: [150000, 150000], Section80CCD1B: [50000, 50000], Section80D: [22000, 22000], Section80TTA: [14260, 10000] },
    interestPay: { b: 1240, c: 860 },
    tds2: [
      { gross: 82400, tax: 8240, head: "OS" },
      { gross: 1500000, tax: 150000, head: "BP" },
    ],
    tds3: true,
    tcs: [],
    challans: [
      { date: "2021-12-10", amount: 150000 },
      { date: "2022-03-08", amount: 200000 },
      { date: "2022-07-21", amount: 80000 },
    ],
  }),
);

const signing = (peak, more = {}) => [{ NameOfInstitution: "EXAMPLE OVERSEAS BANK", AddressOfInstitution: "1 EXAMPLE STREET", CountryName: "EXAMPLELAND", CountryCodeExcludingIndia: "64", ZipCode: "100003", NameMentionedInAccnt: "A B SAMPLE", InstitutionAccountNumber: "1000030001", PeakBalanceOrInvestment: peak, IncAccuredTaxFlag: "N", ...more }];

json(
  "itr_itr2_ay2023.json",
  scheduleReturn({
    form: "2",
    layout: 2023,
    ay: 2023,
    sec: 11,
    status: { NewTaxRegime: "N" },
    created: "2023-07-18",
    verified: "2023-07-18",
    hp: { alv: 264000, taxes: 12000, letOut: "Y", tenant: true },
    stt: { sale: 148000, cost: 120000, exp: 300 },
    os: { savings: 16120, deposit: 121300, refund: 2140, dividends: [4100, 2600, 0, 7300, 0] },
    via: { Section80C: [150000, 150000], Section80D: [25000, 25000], Section80G: [20000, 10000], Section80TTA: [16120, 10000] },
    interestPay: { b: 420, c: 190 },
    tds2: [{ gross: 121300, tax: 12130, head: "OS" }],
    tcs: [{ claimed: 0 }],
    challans: [
      { date: "2022-09-08", amount: 9000 },
      { date: "2023-03-06", amount: 12000 },
      { date: "2023-07-17", amount: 7000 },
    ],
    fa: { DetailsOfAccntsHvngSigningAuth: signing(512000, { IncAccuredInAcc: 0, IncOfferedAmt: 0 }) },
  }),
);

json(
  "itr_itr2_ay2024_revised.json",
  scheduleReturn({
    form: "2",
    layout: 2024,
    ay: 2024,
    sec: 17,
    originalOn: "2024-07-05",
    status: { OptOutNewTaxRegime: "N" },
    created: "2024-12-17",
    verified: "2024-12-17",
    hp: { alv: 276000, taxes: 12000, letOut: "Y", tenant: true },
    stt: { sale: 380000, cost: 342000, exp: 700 },
    s112A: [
      { isin: "INE000A01001", name: "EXAMPLE INDUSTRIES LIMITED", units: 100, sale: 310000, cost: 205000, exp: 520 },
      { isin: "INF000C01003", name: "EXAMPLE EQUITY FUND - DIRECT GROWTH", sale: 90000, cost: 70000 },
    ],
    os: { savings: 18340, deposit: 143200, dividends: [5200, 0, 6100, 2400, 0] },
    exempt: 12400,
    interestPay: { b: 2100, c: 940 },
    tds2: [
      { gross: 143200, tax: 14320, head: "OS" },
      { gross: 13700, tax: 1370, head: "OS" },
    ],
    tds3: true,
    tcs: [],
    challans: [
      { date: "2023-12-11", amount: 30000 },
      { date: "2024-03-07", amount: 35000 },
      { date: "2024-07-10", amount: 18000 },
    ],
  }),
);

json(
  "itr_itr2_ay2025_updated.json",
  scheduleReturn({
    form: "2",
    layout: 2025,
    ay: 2025,
    sec: 21,
    originalOn: "2025-08-21",
    status: { OptOutNewTaxRegime: "N" },
    created: "2026-05-19",
    verified: "2026-05-19",
    hp: { alv: 288000, taxes: 12000, letOut: "Y", tenant: true },
    stt: { sale: 410000, cost: 371000, exp: 600 },
    sttBefore: { sale: 220000, cost: 196000, exp: 300 },
    s112A: [
      { isin: "INE000A01001", name: "EXAMPLE INDUSTRIES LIMITED", sale: 280000, cost: 190000, before: true },
      { isin: "INE000B01002", name: "EXAMPLE BANK LIMITED", sale: 175000, cost: 150000 },
      { isin: "INF000C01003", name: "EXAMPLE EQUITY FUND - DIRECT GROWTH", sale: 40000, cost: 52000 },
    ],
    os: { savings: 21480, deposit: 168900, dividends: [6100, 3300, 0, 8200, 1400], rows: [{ nature: "Interest on a deposit with a society", amount: 4200 }] },
    interestPay: { b: 1880, c: 1020 },
    tds2: [
      { gross: 168900, tax: 16890, head: "OS", section: "94A" },
      { gross: 19000, tax: 1900, head: "OS", section: "194" },
    ],
    challans: [
      { date: "2024-09-11", amount: 40000 },
      { date: "2025-03-05", amount: 35000 },
      { date: "2025-08-20", amount: 15000 },
    ],
    // what Part B-TTI leaves payable, and the additional tax on it
    updated: { before: 541380, payable: 5030, paidOn: "2026-07-20" },
  }),
);

json(
  "itr_itr3_ay2026.json",
  scheduleReturn({
    form: "3",
    layout: 2026,
    ay: 2026,
    sec: 11,
    status: { IncFrmBusOrProf: "Y", Form10IEAEarlierAYOldRegime: "N", F10IEACurrAYOldRegime: "Y" },
    created: "2026-07-08",
    verified: "2026-07-08",
    hp: { alv: 300000, taxes: 12000, letOut: "Y", tenant: true },
    receipts: 5400000,
    lossBroughtForward: LOSS_2022,
    otherAssets: { sale: 142000, cost: 131000, exp: 200 },
    s112A: [{ isin: "INE000A01001", name: "EXAMPLE INDUSTRIES LIMITED", sale: 330000, cost: 240000 }],
    s115AD: true,
    os: { savings: 24100, deposit: 190400, others: 6200, dividends: [7200, 0, 9100, 0, 2600] },
    via: { Section80C: [150000, 150000], Section80D: [25000, 25000], Section80TTA: [24100, 10000] },
    tds2: [
      { gross: 190400, tax: 19040, head: "OS", section: "194A" },
      { gross: 3200000, tax: 320000, head: "BP", section: "194J" },
    ],
    tcs: [
      { collected: 5000, claimed: 5000 },
      { collected: 2400, claimed: 2400 },
    ],
    challans: [],
    fa: {
      DtlsForeignEquityDebtInterest: [
        { CountryName: "EXAMPLELAND", CountryCodeExcludingIndia: "2", NameOfEntity: "EXAMPLE GLOBAL INC", AddressOfEntity: "1 EXAMPLE AVENUE", ZipCode: "100004", NatureOfEntity: "Listed company", InterestAcquiringDate: "2024-02-12", InitialValOfInvstmnt: 210000, PeakBalanceDuringPeriod: 286000, ClosingBalance: 274000, TotGrossAmtPaidCredited: 1800, TotGrossProceeds: 0 },
        { CountryName: "EXAMPLELAND", CountryCodeExcludingIndia: "2", NameOfEntity: "EXAMPLE DEVICES INC", AddressOfEntity: "2 EXAMPLE AVENUE", ZipCode: "100005", NatureOfEntity: "Listed company", InterestAcquiringDate: "2025-01-20", InitialValOfInvstmnt: 96000, PeakBalanceDuringPeriod: 118000, ClosingBalance: 0, TotGrossAmtPaidCredited: 0, TotGrossProceeds: 112000 },
      ],
      DetailsOfAccntsHvngSigningAuth: signing(702000),
    },
  }),
);

// -- Each form in more years ---------------------------------------------------------------------------------------------------

xml(
  "itr_itr1_ay2019.xml",
  flatReturn({ form: "1", layout: 2018, ay: 2019, sec: 11, created: "2019-08-02", verified: "2019-08-02", salary: 912000, hp: { rent: 96000, taxes: 4000 }, otherSources: 21400, via: { Section80C: [90000, 90000], Section80D: [12000, 12000], Section80TTA: [3400, 3400] }, tdsSalary: [{ employer: "EXAMPLE TEXTILES LIMITED", income: 912000, tax: 101000 }] }),
);

json(
  "itr_itr1_ay2023.json",
  flatReturn({ form: "1", layout: 2018, ay: 2023, sec: 12, status: { NewTaxRegime: "N" }, created: "2023-11-04", verified: "2023-11-04", salary: 540000, otherSources: 63200, lateFee: 1000, via: { Section80C: [60000, 60000], Section80TTB: [50000, 50000] }, tdsSalary: [{ employer: "EXAMPLE STATE PENSION OFFICE", income: 540000, tax: 0 }] }),
);

json(
  "itr_itr1_ay2025.json",
  flatReturn({ form: "1", layout: 2018, ay: 2025, sec: 11, status: { OptOutNewTaxRegime: "N" }, created: "2025-09-09", verified: "2025-09-09", salary: 1325000, otherSources: 7800, tdsSalary: [{ employer: "EXAMPLE HOSPITALS LIMITED", income: 850000, tax: 91000 }, { employer: "EXAMPLE DIAGNOSTICS LLP", income: 475000, tax: 52000 }] }),
);

json(
  "itr_itr4_ay2021.json",
  flatReturn({ form: "4", layout: 2018, ay: 2021, sec: 11, status: { NewTaxRegime: "N" }, created: "2021-12-28", verified: "2021-12-28", receipts: 640000, otherSources: 5100, via: { Section80C: [40000, 40000] }, tdsOther: [{ payer: "EXAMPLE CLINIC", receipt: 640000, tax: 48000 }] }),
);

json(
  "itr_itr4_ay2024.json",
  flatReturn({ form: "4", layout: 2018, ay: 2024, sec: 11, status: { OptOutNewTaxRegime: "N" }, created: "2024-07-29", verified: "2024-07-29", receipts: 1860000, hp: { rent: 132000, taxes: 2000 }, otherSources: 32600, tdsOther: [{ payer: "EXAMPLE ARCHITECTS", receipt: 1100000, tax: 110000 }, { payer: "EXAMPLE STUDIO LLP", receipt: 420000, tax: 42000, claimed: 42000 }] }),
);

json(
  "itr_itr2_ay2021.json",
  scheduleReturn({
    form: "2",
    layout: 2021,
    ay: 2021,
    sec: 11,
    status: { NewTaxRegime: "Y" },
    created: "2021-12-30",
    s112A: [{ isin: "INF000C01003", name: "EXAMPLE EQUITY FUND - DIRECT GROWTH", sale: 512000, cost: 344000 }],
    os: { savings: 2300, deposit: 412000, dividends: [0, 8800, 0, 0, 12100] },
    tds2: [{ gross: 412000, tax: 30900, head: "OS" }],
    challans: [{ date: "2021-03-12", amount: 25000 }],
    fa: { DtlsForeignCustodialAcc: [{ CountryName: "EXAMPLELAND", CountryCodeExcludingIndia: "2", FinancialInstName: "EXAMPLE BROKERS INC", FinancialInstAddress: "3 EXAMPLE AVENUE", ZipCode: "100006", AccountNumber: "300003", Status: "OWNER", AccOpenDate: "2019-04-08", PeakBalanceDuringPeriod: 164000, ClosingBalance: 151000, GrossAmtPaidCredited: 900, NatureOfAmount: "D" }] },
  }),
);

xml(
  "itr_itr3_ay2019.xml",
  scheduleReturn({
    form: "3",
    layout: 2019,
    ay: 2019,
    sec: 12,
    status: {},
    created: "2020-01-21",
    receipts: 980000,
    stt: { sale: 71000, cost: 64000 },
    os: { savings: 4100, deposit: 0, dividends: [0, 0, 0, 0, 0] },
    lateFee: 5000,
    tds2: [{ gross: 980000, tax: 98000, head: "BP" }],
  }),
);

json(
  "itr_itr3_ay2024.json",
  scheduleReturn({
    form: "3",
    layout: 2024,
    ay: 2024,
    sec: 11,
    status: { OptOutNewTaxRegime: "Y" },
    created: "2024-07-30",
    verified: "2024-07-30",
    receipts: 1740000,
    otherAssets: { sale: 88000, cost: 61000 },
    os: { savings: 9900, deposit: 27400, dividends: [0, 0, 0, 0, 0] },
    via: { Section80C: [110000, 110000], Section80TTA: [9900, 9900] },
    tds2: [{ gross: 1740000, tax: 174000, head: "BP" }],
    tcs: [],
    challans: [{ date: "2024-03-14", amount: 20000 }],
  }),
);

console.log("wrote the return fixtures under fixtures/tax");
