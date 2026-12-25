// What money was spent on, read from what a statement prints about the other side. Pure.
//
// Four readings, the first that answers decides:
//   1. a name known everywhere it trades (BRANDS): the company behind a statement line, under whichever of its names is printed
//   2. words in the other side's name, in what the payer typed with the payment, or in the category the issuer printed
//   3. the merchant category code a bank prints with a card or UPI payment (ISO 18245)
//   4. what kind of line it is: cash from a machine, a payment to a person, a payment app that names no shop
// A company that only carries the payment (a card-bill app, a payment app, a gateway) is read past where its UPI handle says
// more: the company or the product the handle names decides before the carrier's own category.
// The owner's mark on a party decides over all of them (marks.ts). None of the lists knows anybody in particular.

import { t, type StringKey } from "@/strings";

export const SPEND_CATEGORIES = [
  "groceries",
  "food",
  "shopping",
  "travel",
  "transport",
  "bills",
  "home",
  "health",
  "fun",
  "software",
  "education",
  "insurance",
  "giving",
  "people",
  "cash",
  "apps",
  "fees",
  "membership",
  "cardBills",
  "other",
  "paidForYou",
  "cashback",
] as const;
export type SpendCategory = (typeof SPEND_CATEGORIES)[number];

/**
 * The English names as the journal of decisions words them ("Spending: file … under …", decisions/actions/goals.ts; worded
 * each time from the category's key, which is what the journal stores): the same words as the catalog's, for that one use. Everything a page shows asks `categoryLabel` instead.
 */
export const CATEGORY_LABEL: Record<SpendCategory, string> = {
  groceries: "Groceries",
  food: "Eating out and food delivery",
  shopping: "Shopping",
  travel: "Travel and stays",
  transport: "Fuel, cabs and commute",
  bills: "Bills and recharges",
  home: "Rent and home",
  health: "Medical",
  fun: "Entertainment",
  software: "Subscriptions and software",
  education: "Education",
  insurance: "Insurance",
  giving: "Gifts and donations",
  people: "Paid to people",
  cash: "Cash withdrawn",
  apps: "Payment apps (shop not named)",
  fees: "Fees, interest and charges",
  membership: "Annual and membership fees",
  cardBills: "Card spending with no statement here",
  other: "Other",
  paidForYou: "Reimbursed, or paid into a card for you",
  cashback: "Cashback and rewards",
};

const CATEGORY_KEY: Record<SpendCategory, StringKey> = {
  groceries: "spending.categories.groceries",
  food: "spending.categories.food",
  shopping: "spending.categories.shopping",
  travel: "spending.categories.travel",
  transport: "spending.categories.transport",
  bills: "spending.categories.bills",
  home: "spending.categories.home",
  health: "spending.categories.health",
  fun: "spending.categories.fun",
  software: "spending.categories.software",
  education: "spending.categories.education",
  insurance: "spending.categories.insurance",
  giving: "spending.categories.giving",
  people: "spending.categories.people",
  cash: "spending.categories.cash",
  apps: "spending.categories.apps",
  fees: "spending.categories.fees",
  membership: "spending.categories.membership",
  cardBills: "spending.categories.cardBills",
  // a key of a group cannot be "other": that names one of the forms of a text by number
  other: "spending.categories.otherSpending",
  paidForYou: "spending.categories.paidForYou",
  cashback: "spending.categories.cashback",
};

/** A category's name as shown, in the language of the app. */
export const categoryLabel = (c: SpendCategory): string => t(CATEGORY_KEY[c]);

/** Categories the owner can file a party under; the rest are what a line is, not what it bought. */
export const MARKABLE: readonly SpendCategory[] = SPEND_CATEGORIES.filter((c) => c !== "paidForYou" && c !== "cashback" && c !== "cardBills");

export const isSpendCategory = (s: unknown): s is SpendCategory => typeof s === "string" && (SPEND_CATEGORIES as readonly string[]).includes(s);

interface Brand {
  name: string;
  category: SpendCategory;
  /** Tested on the party's text in capitals, with single spaces; \b is a word edge, and glued names are listed as they are printed. */
  re: RegExp;
}

const brand = (name: string, category: SpendCategory, re: RegExp): Brand => ({ name, category, re });

/**
 * Companies a statement names in many ways: by brand, by registered company, glued to a city or behind a gateway.
 * The more particular name comes first (a company's grocery arm before the company).
 *
 * What belongs here: a company that trades across India or the world under one name, so that anyone's statements may show
 * it. A shop of one town or one region does not: its owner files it once on the page (marks.ts), which is theirs alone.
 * The list is a start, not a census; whoever's statements show many unnamed shops adds the national ones here.
 */
export const BRANDS: readonly Brand[] = [
  // food delivery and quick commerce
  brand("Swiggy Instamart", "groceries", /INSTAMART/),
  brand("Swiggy", "food", /SWIGGY|BUNDL ?TECH/),
  brand("Zomato", "food", /ZOMATO|ETERNAL LIMITED/),
  brand("Blinkit", "groceries", /BLINKIT|BLINK ?COMMERCE|GROFERS/),
  brand("Zepto", "groceries", /\bZEPTO|KIRANAKART/),
  brand("BigBasket", "groceries", /BIG ?BASKET|INNOVATIVE ?RETAIL|SUPERMARKET ?GROCERY/),
  brand("Dunzo", "groceries", /\bDUNZO/),
  brand("Amazon groceries", "groceries", /AMAZON.*(?:GROCERY|FRESH|PANTRY)|AMAZON ?RETAIL/),
  brand("Reliance Fresh and Smart", "groceries", /RELIANCE ?(?:FRESH|SMART|MART|RETAIL)|\bJIOMART/),
  brand("DMart", "groceries", /\bD ?MART\b|AVENUE ?SUPERMART/),
  brand("More", "groceries", /MORE ?RETAIL|MORE ?SUPERMARKET/),
  brand("Spencer's", "groceries", /SPENCER/),
  brand("Licious", "groceries", /LICIOUS|DELIGHTFUL ?GOURMET/),
  brand("Country Delight", "groceries", /COUNTRY ?DELIGHT/),
  brand("Milkbasket", "groceries", /MILKBASKET/),
  brand("FreshMenu", "food", /FRESHMENU/),
  brand("Faasos", "food", /FAASOS|REBEL ?FOODS/),
  brand("Domino's", "food", /DOMINO|JUBILANT ?FOOD/),
  brand("McDonald's", "food", /MC ?DONALD|HARDCASTLE|CONNAUGHT ?PLAZA ?REST/),
  brand("KFC", "food", /\bKFC\b/),
  brand("Pizza Hut", "food", /PIZZA ?HUT/),
  brand("Burger King", "food", /BURGER ?KING/),
  brand("Subway", "food", /\bSUBWAY/),
  brand("Starbucks", "food", /STARBUCKS/),
  brand("Cafe Coffee Day", "food", /CAFE ?COFFEE ?DAY|COFFEE ?DAY ?GLOBAL/),
  brand("Third Wave Coffee", "food", /THIRD ?WAVE ?COFFEE/),
  brand("Blue Tokai", "food", /BLUE ?TOKAI/),
  brand("Taco Bell", "food", /TACO ?BELL/),
  brand("Papa John's", "food", /PAPA ?JOHN/),
  brand("EazyDiner", "food", /EAZY ?DINER/),
  brand("Dineout", "food", /\bDINEOUT/),
  brand("District", "fun", /\bDISTRICT ?(?:DININ|BY ZOMATO|MOVIES|EVENTS)|ORBGEN/),
  // shopping
  brand("Amazon Web Services", "software", /AMAZON ?(?:WEB ?SERV|AWS)|\bAWS\b|AMAZONAWS/),
  brand("Amazon Prime", "fun", /AMAZON ?PRIME|PRIME ?VIDEO/),
  brand("Amazon", "shopping", /AMAZON|\bAMZN/),
  brand("Flipkart", "shopping", /FLIPKART|\bEKART/),
  brand("Myntra", "shopping", /MYNTRA/),
  brand("Ajio", "shopping", /\bAJIO/),
  brand("Nykaa", "shopping", /NYKAA|FSN ?E ?COMMERCE/),
  brand("Meesho", "shopping", /MEESHO/),
  brand("Tata Cliq", "shopping", /TATA ?CLIQ/),
  brand("Croma", "shopping", /\bCROMA\b|INFINITI ?RETAIL/),
  brand("Reliance Digital", "shopping", /RELIANCE ?DIGITAL/),
  brand("Decathlon", "shopping", /DECATHLON/),
  brand("IKEA", "shopping", /\bIKEA/),
  brand("Lifestyle", "shopping", /LIFESTYLE ?INTERNATIONAL/),
  brand("Shoppers Stop", "shopping", /SHOPPERS ?STOP/),
  brand("Westside", "shopping", /WESTSIDE|\bTRENT ?L/),
  brand("H&M", "shopping", /\bH ?& ?M\b|HENNES/),
  brand("Zara", "shopping", /\bZARA\b|INDITEX/),
  brand("Uniqlo", "shopping", /UNIQLO/),
  brand("Apple", "shopping", /\bAPPLE ?(?:STORE|INDIA|RETAIL)/),
  brand("Lenskart", "shopping", /LENSKART/),
  brand("FirstCry", "shopping", /FIRSTCRY|BRAINBEES/),
  brand("Pepperfry", "shopping", /PEPPERFRY/),
  brand("Urban Ladder", "shopping", /URBAN ?LADDER/),
  brand("Landmark", "shopping", /\bLANDMARK ?L/),
  brand("Tanishq and Titan", "shopping", /TANISHQ|\bTITAN ?(?:COMPANY|EYE|WORLD)/),
  brand("Fabindia", "shopping", /FABINDIA/),
  brand("Reliance Trends and Brands", "shopping", /RELIANCE ?(?:TRENDS|BRANDS)/),
  brand("Bata", "shopping", /\bBATA\b/),
  brand("Vijay Sales", "shopping", /VIJAY ?SALES/),
  // travel and stays
  brand("MakeMyTrip", "travel", /MAKE ?MY ?TRI|\bMMT\b/),
  brand("Goibibo", "travel", /GOIBIBO|\bIBIBO/),
  brand("Cleartrip", "travel", /CLEARTRIP/),
  brand("Yatra", "travel", /\bYATRA\b/),
  brand("EaseMyTrip", "travel", /EASE ?MY ?TRIP|EASY ?TRIP ?PLANNERS/),
  brand("ixigo", "travel", /\bIXIGO|LE ?TRAVENUES/),
  brand("IRCTC", "travel", /IRCTC|INDIAN ?RAILWAY/),
  brand("redBus", "travel", /RED ?BUS/),
  brand("AbhiBus", "travel", /ABHIBUS/),
  brand("IndiGo", "travel", /\bINDIGO\b|INTERGLOBE ?AVIATION/),
  brand("Air India", "travel", /AIR ?INDIA/),
  brand("Vistara", "travel", /VISTARA|TATA ?SIA/),
  brand("Akasa Air", "travel", /AKASA|SNV ?AVIATION/),
  brand("SpiceJet", "travel", /SPICEJET/),
  brand("Emirates", "travel", /\bEMIRATES\b/),
  brand("Singapore Airlines", "travel", /SINGAPORE ?AIRLINES/),
  brand("Qantas", "travel", /QANTAS/),
  brand("Airbnb", "travel", /AIRBNB/),
  brand("Booking.com", "travel", /BOOKING\.COM|BOOKING ?COM\b/),
  brand("Agoda", "travel", /\bAGODA/),
  brand("Expedia", "travel", /EXPEDIA/),
  brand("OYO", "travel", /\bOYO\b|ORAVEL/),
  brand("Marriott", "travel", /MARRIOTT/),
  brand("Taj Hotels", "travel", /INDIAN ?HOTELS ?CO|\bTAJ ?(?:HOTEL|MAHAL ?HOTEL)/),
  // getting around
  brand("Uber", "transport", /\bUBER/),
  brand("Ola", "transport", /\bOLA ?(?:CABS|MONEY|ELECTRIC)?\b|OLACABS|OLAMONEY|ANI ?TECHNOLOGIES/),
  brand("Zoomcar", "transport", /ZOOMCAR/),
  brand("Rapido", "transport", /RAPIDO|ROPPEN/),
  brand("Namma Yatri", "transport", /NAMMA ?YATRI/),
  brand("BluSmart", "transport", /BLUSMART/),
  brand("Metro rail", "transport", /METRO ?RAIL|\b[BCDHKM]MRCL?\b/),
  brand("FASTag", "transport", /FAS ?TAG|\bNETC\b|\bNHAI\b/),
  brand("Indian Oil", "transport", /INDIAN ?OIL|\bIOCL\b/),
  brand("Bharat Petroleum", "transport", /BHARAT ?PETROLEUM|\bBPCL\b/),
  brand("Hindustan Petroleum", "transport", /HINDUSTAN ?PETROLEUM|\bHPCL\b/),
  brand("Shell", "transport", /\bSHELL ?(?:INDIA|PETROL|FUEL)/),
  // phone, internet, utilities
  brand("Airtel", "bills", /AIRTEL|BHARTI ?AIRETEL/),
  brand("Jio", "bills", /\bJIO\b|RELIANCE ?JIO|\bMYJIO|\bJIO ?(?:MOBILITY|FIBER|PREPAID|POSTPAID|RECHARGE)/),
  brand("Vi", "bills", /VODAFONE|\bIDEA ?CELLULAR/),
  brand("BSNL", "bills", /\bBSNL\b/),
  brand("ACT Fibernet", "bills", /\bACT ?(?:FIBERNET|BROADBAND|TV)\b|\bACTTV|ATRIA ?CONVERGENCE/),
  brand("Tata Play", "bills", /TATA ?(?:PLAY|SKY)/),
  brand("Electricity", "bills", /\b(?:BESCOM|TNEB|TANGEDCO|TNPDCL|MSEDCL|BSES|TSSPDCL|APSPDCL|KSEB|CESC|TORRENT ?POWER|ADANI ?ELECTRICITY|TATA ?POWER)\b|BANGALORE ?ELECTRICITY/),
  brand("Piped and bottled gas", "bills", /INDANE|\bHP ?GAS\b|BHARAT ?GAS|MAHANAGAR ?GAS|INDRAPRASTHA ?GAS|\bGAIL ?GAS/),
  // subscriptions and software
  brand("Netflix", "fun", /NETFLIX/),
  brand("Spotify", "fun", /SPOTIFY/),
  brand("Disney+ Hotstar", "fun", /HOTSTAR|NOVI ?DIGITAL|JIOSTAR|JIOCINEMA/),
  brand("YouTube", "fun", /YOUTUBE/),
  brand("Sony LIV", "fun", /SONY ?LIV/),
  brand("Zee5", "fun", /\bZEE5|ZEE ?ENTERTAINMENT/),
  brand("PlayStation", "fun", /PLAYSTATION/),
  brand("Steam", "fun", /\bSTEAM ?(?:GAMES|PURCHASE)|STEAMPOWERED|\bVALVE\b/),
  brand("BookMyShow", "fun", /BOOK ?MY ?SHOW|BIGTREE/),
  brand("PVR INOX", "fun", /\bPVR\b|\bINOX\b|PVRCINEMAS/),
  brand("Google", "software", /GOOGLE ?(?:ONE|PLAY|STORAGE|WORKSP|CLOUD|\*)|GOOGLECLOUD/),
  brand("Apple services", "software", /APPLE\.COM|APPLE ?(?:MEDIA ?)?SERVICES|\bITUNES/),
  brand("Microsoft", "software", /MICROSOFT|\bMSFT\b/),
  brand("Adobe", "software", /\bADOBE/),
  brand("GitHub", "software", /GITHUB/),
  brand("OpenAI", "software", /OPENAI|CHATGPT/),
  brand("Anthropic", "software", /ANTHROPIC|\bCLAUDE\.AI/),
  brand("Notion", "software", /\bNOTION\b/),
  brand("Figma", "software", /\bFIGMA/),
  brand("Dropbox", "software", /DROPBOX/),
  brand("LinkedIn", "software", /LINKEDIN/),
  brand("GoDaddy", "software", /GODADDY/),
  brand("Namecheap", "software", /NAMECHEAP/),
  brand("Cloudflare", "software", /CLOUDFLARE/),
  brand("DigitalOcean", "software", /DIGITALOCEAN/),
  brand("Vercel", "software", /\bVERCEL/),
  brand("Zoom", "software", /\bZOOM\.US|ZOOM ?VIDEO/),
  brand("Perplexity", "software", /PERPLEXITY/),
  brand("Audible", "fun", /AUDIBLE/),
  brand("Kindle", "fun", /KINDLE/),
  // health
  brand("Apollo", "health", /\bAPOLLO(?! ?TYRE)/),
  brand("PharmEasy", "health", /PHARMEASY|AXELIA/),
  brand("Tata 1mg", "health", /\b1MG\b|TATA ?1MG/),
  brand("Netmeds", "health", /NETMEDS/),
  brand("MedPlus", "health", /MEDPLUS/),
  brand("Practo", "health", /PRACTO/),
  brand("Cult.fit", "health", /CULT ?FIT|CUREFIT/),
  // home
  brand("Urban Company", "home", /URBAN ?COM(?:PANY)?\b|URBANCLAP/),
  brand("NoBroker", "home", /NOBROKER/),
  // insurance
  brand("LIC", "insurance", /\bLIC\b|LIFE ?INSURANCE ?CORP/),
  brand("HDFC Ergo", "insurance", /HDFC ?ERGO/),
  brand("HDFC Life", "insurance", /HDFC ?LIFE/),
  brand("ICICI Lombard", "insurance", /ICICI ?LOMBARD/),
  brand("ICICI Prudential Life", "insurance", /ICICI ?PRU(?:DENTIAL)? ?LIFE/),
  brand("Star Health", "insurance", /STAR ?HEALTH/),
  brand("Niva Bupa", "insurance", /NIVA ?BUPA|MAX ?BUPA/),
  brand("Care Health", "insurance", /CARE ?HEALTH ?INS/),
  brand("Aditya Birla Health", "insurance", /ADITYA ?BIRLA ?HE/),
  brand("Acko", "insurance", /\bACKO\b/),
  brand("Digit", "insurance", /GO ?DIGIT/),
  brand("Policybazaar", "insurance", /POLICY ?BAZAAR/),
  // giving
  brand("Crowdfunding", "giving", /IMPACT ?GURU|\bMILAAP|\bKETTO\b|GIVE ?INDIA/),
  // a card bill paid from a bank: the purchases are on the card's own statement
  brand("CRED", "cardBills", /\bCRED\b|CRED ?CLUB|DREAMPLUG/),
  brand("American Express", "cardBills", /AMERICAN ?EXPRES|\bAMEX\b/),
  brand("SBI Card", "cardBills", /SBI ?CARD/),
  // payment apps and gateways that name no shop
  brand("Paytm", "apps", /PAYTM|ONE97/),
  brand("PhonePe", "apps", /PHONEPE/),
  brand("Google Pay", "apps", /GOOGLE ?PAY|\bGPAY\b/),
  brand("BharatPe", "apps", /BHARATPE/),
  brand("Razorpay", "apps", /RAZORPAY|\bRAZP\b/),
  brand("PayU", "apps", /\bPAYU\b/),
  brand("Cashfree", "apps", /CASHFREE/),
  brand("CCAvenue", "apps", /CCAVENUE|AVENUES ?INDIA/),
  brand("BillDesk", "apps", /BILLDESK/),
  brand("Citrus Pay", "apps", /CITRUS ?PAY/),
  brand("Instamojo", "apps", /INSTAMOJO/),
  brand("Pine Labs", "apps", /PINE ?LABS/),
  brand("MobiKwik", "apps", /MOBIKWIK/),
  brand("PayPal", "apps", /PAYPAL/),
  brand("FreeCharge", "apps", /FREECHARGE/),
];

/** Words that say what a place sells, whoever it is. The first rule with a word in the text decides. */
const WORDS: readonly (readonly [SpendCategory, RegExp])[] = [
  ["home", /\bRENT(?:AL)?\b|\bMAINTENANCE\b|\bSOCIETY\b|\bAPARTMENT ?OWNERS|\bLANDLORD\b|\bPLUMB|\bELECTRICIAN\b|\bCARPENT|\bFURNITURE\b|\bPACKERS\b|\bHOUSE ?KEEPING|\bMAID\b/],
  ["insurance", /\bINSURANCE\b|\bASSURANCE\b|\bPREMIUM\b|\bPMJJBY\b|\bPMSBY\b/],
  ["education", /\bSCHOOL\b|\bCOLLEGE\b|\bUNIVERSITY\b|\bTUITION\b|\bACADEMY\b|\bCOURSE(?:RA)?\b|\bUDEMY\b|\bEDUCATION|\bINSTITUTE\b/],
  ["cardBills", /CREDIT ?CARD|\bCARD ?(?:PAYMENT|BILL)|\bCC ?(?:PAYMENT|BILL)/],
  ["health", /PHARMA|\bMEDICAL|\bMEDICINE|\bHOSPITALS?\b|\bCLINIC|\bDIAGNOSTIC|\bDENTAL|\bDENTIST|\bDOCTOR|\bLABS?\b|\bHEALTH ?CARE|\bOPTIC|\bPHYSIO|\bGYM\b|\bFITNESS\b|\bDRUG ?STORES?\b/],
  ["transport", /\bPETROL|\bFUEL|\bFILLING ?STATION|\bSERVICE ?STATION|GAS ?STATION|\bPARKING\b|\bPARKI\b|\bTOLL\b|\bCABS?\b|\bTAXI|\bAUTO ?SERVICE|\bMETRO\b|\bTRANSPORT|\bAUTOMOBILE|\bMOTORS?\b|\bAUTO\b|\bCARS\b|\bTYRES?\b|\bGARAGE\b/],
  ["travel", /\bAIRLINES?\b|\bAIRWAYS\b|\bAIRPORT\b|\bFLIGHTS?\b|\bTRAVELS?\b|\bTOURS?\b|\bHOTELS?\b|\bRESORTS?\b|\bHOLIDAY|\bHOMESTAY\b|\bLOUNGE\b|\bRAILWAYS?\b|\bVISA ?(?:FEE|APPLICATION)|\bVFS\b|\bFOREX\b|\bLODGE\b/],
  ["groceries", /\bGROCER|SUPER ?MARKET|\bSUPERMART|\bHYPERMARKET|\bPROVISION|\bKIRANA|\bVEGETABLE|\bFRUITS?\b|\bDAIRY\b|\bMILK\b|\bFRESH\b|\bBAKERY\b|\bBAKERS\b|\bSTORES\b|\bMART\b|\bFOOD ?STORES?\b/],
  ["food", /RESTAURANT|\bRESTA\b|\bCAFE\b|\bCOFFEE\b|\bPIZZA|\bBURGER|\bBIRYANI|\bKITCHEN|\bDHABA\b|\bBHAVAN\b|\bFOODS?\b|\bEATERY|\bDINER?\b|\bDINING\b|\bBISTRO\b|\bBAR\b|\bBREW|\bPUB\b|\bTEA\b|\bCHAI\b|\bSWEETS?\b|\bICE ?CREAM|\bJUICE|\bCATER|\bHOSPITALIT|\bBARBEQUE|\bGRILL\b|\bTIFFIN|\bMESS\b|\bFAST ?FOOD/],
  ["fun", /\bCINEMAS?\b|\bMOVIES?\b|\bTHEAT(?:RE|ER)S?\b|\bMULTIPLEX|\bGAMES?\b|\bGAMING\b|\bBOWLING|\bAMUSEMENT|\bMUSEUM\b|\bZOO\b|\bECO ?PARK\b|\bCONCERT|\bEVENTS?\b|\bTICKETS?\b|\bCLUB\b/],
  ["bills", /\bELECTRICITY\b|\bBROADBAND\b|\bRECHARGE\b|\bPREPAID\b|\bPOSTPAID\b|\bTELECOM|\bMOBILE ?BILL|\bWATER ?(?:BOARD|BILL|SUPPLY)|\bDTH\b|\bUTILIT|\bCABLE ?TV|\bGAS ?(?:BILL|AGENC)/],
  ["software", /\bSUBSCRIPTION\b|\bSOFTWARE\b|\bHOSTING\b|\bDOMAINS?\b|\bCLOUD\b|\bSAAS\b|\.(?:COM|IO|AI|APP|DEV|CO|NET)\b/],
  ["giving", /\bDONATION|\bDONATE|\bCHARITY|\bCHARITABLE|\bFOUNDATION\b|\bTRUST\b|\bTEMPLE\b|\bGIFTS?\b|\bRELIEF ?FUND/],
  ["shopping", /\bRETAIL|\bFASHION|\bCLOTH|\bGARMENT|\bTEXTILE|\bSILKS?\b|\bSAREES?\b|\bAPPAREL|\bFOOTWEAR|\bSHOES?\b|\bJEWEL|\bELECTRONIC|\bMOBILES?\b|\bBOOKS?\b|\bSTATIONER|\bMALL\b|\bBAZAAR\b|\bEMPORIUM|\bBOUTIQUE|\bSHOPP?E?\b|\bSHOPPING\b|\bTRADERS\b|\bENTERPRISES\b|\bAGENCIES\b|\bHARDWARE\b|\bCOSMETIC|\bSALON\b|\bSPA\b|\bDEPARTMENT|\bE ?COMMERC|\bMISC ?STORE/],
];

/** A merchant category code (ISO 18245), as banks print it with a card or UPI payment. */
export function categoryOfCode(code: string | null): SpendCategory | null {
  if (code === null || !/^\d{4}$/.test(code)) return null;
  const n = Number(code);
  if (n === 0) return "people";
  if (n === 5411 || n === 5422 || n === 5441 || n === 5451 || n === 5462 || n === 5499) return "groceries";
  if (n >= 5811 && n <= 5814) return "food";
  if (n === 5541 || n === 5542 || n === 5983 || n === 4121 || n === 4111 || n === 4112 || n === 4131 || n === 4784 || n === 7523 || (n >= 7531 && n <= 7549) || (n >= 5511 && n <= 5599)) return "transport";
  if ((n >= 3000 && n <= 3999) || n === 4511 || n === 4722 || n === 7011 || n === 7012 || n === 4411 || n === 7512) return "travel";
  if (n === 4812 || n === 4814 || n === 4816 || n === 4821 || n === 4899 || n === 4900) return "bills";
  if (n === 5912 || n === 5975 || n === 5976 || (n >= 8011 && n <= 8099) || n === 7941 || n === 7997) return "health";
  if (n === 7832 || n === 7841 || (n >= 7911 && n <= 7999) || n === 5815 || n === 5816) return "fun";
  if (n === 5817 || n === 5818 || n === 5734 || n === 7372 || n === 4816) return "software";
  if (n >= 8211 && n <= 8299) return "education";
  if (n === 5960 || (n >= 6300 && n <= 6399)) return "insurance";
  if (n === 8398 || n === 8661) return "giving";
  if (n === 6010 || n === 6011) return "cash";
  if (n === 6513 || n === 1520 || (n >= 1711 && n <= 1799) || n === 7349 || n === 5712 || n === 5719) return "home";
  if ((n >= 5200 && n <= 5399) || (n >= 5611 && n <= 5733) || (n >= 5931 && n <= 5999)) return "shopping";
  return null;
}

export interface Named {
  /** The company's own name where it is one known everywhere, else null. */
  brand: string | null;
  category: SpendCategory | null;
  why: "brand" | "handle" | "words" | "code" | null;
}

const tidy = (s: string): string => s.toUpperCase().replace(/[_*]+/g, " ").replace(/\s+/g, " ").trim();

/** Which known company a text names, if any. */
export function brandOf(text: string): { name: string; category: SpendCategory } | null {
  const t = tidy(text);
  if (t === "") return null;
  const b = BRANDS.find((x) => x.re.test(t));
  return b ? { name: b.name, category: b.category } : null;
}

/** A company that only carries a payment: a card-bill app, a payment app or a gateway. What was bought is another's to say. */
const carries = (c: SpendCategory): boolean => c === "apps" || c === "cardBills";

/**
 * What a payment company sells under its own name, as its collecting handles name it ("<company>.<product>@",
 * "<company><product>@"). The list follows what such apps sell everywhere (a shop of their own, toll tags, recharges and
 * utility bills, rent, travel, insurance, school fees), not anybody's statements. A handle that says only how the money is
 * collected ("club", "cc", "pay", "upi", "qr", "pg", a number) names no product, and "bill" alone could be a card's bill:
 * the company stays what it is.
 */
const HANDLE_PRODUCTS: readonly (readonly [SpendCategory, RegExp])[] = [
  ["transport", /\bTOLLS?\b|\bFUEL\b|\bMETRO\b|\bPARKING\b|\bCABS?\b/],
  ["shopping", /\bSTORES?\b|\bSHOP(?:PING)?\b|\bMALL\b|\bGIFT ?CARDS?\b|\bVOUCHERS?\b/],
  ["home", /\bRENT(?:AL|PAY)?\b|\bSOCIETY\b|\bMAINTENANCE\b/],
  ["bills", /\bRECHARGES?\b|\bPREPAID\b|\bPOSTPAID\b|\bMOBILE\b|\bDTH\b|\bBROADBAND\b|\bELECTRICITY\b|\bWATER\b|\bGAS\b|\bUTILIT(?:Y|IES)\b/],
  ["insurance", /\bINSURANCE\b/],
  ["travel", /\bTRAVELS?\b|\bFLIGHTS?\b|\bHOTELS?\b|\bBUS\b|\bTRAINS?\b/],
  ["education", /\bEDUCATION\b|\bSCHOOL\b|\bCOLLEGE\b|\bTUITION\b/],
  ["fun", /\bMOVIES?\b|\bEVENTS?\b|\bGAMES?\b/],
  ["food", /\bFOOD\b|\bDINING\b/],
  ["groceries", /\bGROCER(?:Y|IES)\b/],
  ["giving", /\bDONAT(?:E|IONS?)\b/],
  ["health", /\bPHARMACY\b|\bMEDICINES?\b/],
];

/** A UPI handle's own words: what stands before the "@", with its dots, dashes and digits read as spaces. */
export function handleWords(handle: string): string {
  return (handle.split("@")[0] ?? "").toUpperCase().replace(/[^A-Z]+/g, " ").trim();
}

/** A handle's words without the company's own name in front of each ("CRED.FASTAG" and "CREDFASTAG" are both "FASTAG"). */
function beyondCompany(handle: string, company: string): string[] {
  const own = company.toUpperCase().replace(/[^A-Z]/g, "");
  return handleWords(handle)
    .split(" ")
    .map((w) => (w.startsWith(own) ? w.slice(own.length) : w))
    .filter((w) => w !== "");
}

/** The known company a handle begins with ("uber@", "ola.money@"): who was paid, where a bank prints the handle and a number for the name. */
export function brandOfHandle(handle: string): { name: string; category: SpendCategory } | null {
  const words = handleWords(handle);
  const b = words === "" ? undefined : BRANDS.find((x) => x.re.exec(words)?.index === 0);
  return b ? { name: b.name, category: b.category } : null;
}

/**
 * The merchant a payment company's checkout collected for, where the bank prints the company as the name and the handle is
 * "<company>pay.<merchant>@": the merchant's words, else null.
 */
export function paidThrough(name: string, handle: string): string | null {
  const b = brandOf(name);
  if (!b || !carries(b.category)) return null;
  const [first, ...rest] = beyondCompany(handle, b.name);
  return first === "PAY" && /[A-Z]{3}/.test(rest.join("")) ? rest.join(" ") : null;
}

/** What a payment company's handle says was bought through it: a more particular company, or one of its own products. */
function throughHandle(company: { name: string }, handle: string): { brand: string; category: SpendCategory } | null {
  const words = beyondCompany(handle, company.name).join(" ");
  if (words === "") return null;
  const b = BRANDS.find((x) => !carries(x.category) && x.re.test(words));
  if (b) return { brand: b.name, category: b.category };
  const product = HANDLE_PRODUCTS.find(([, re]) => re.test(words));
  return product ? { brand: company.name, category: product[0] } : null;
}

/**
 * The category a party's texts name. `name` is who it is; `said` is the rest printed with it: what the payer typed, the
 * category the issuer printed. A word in the name counts before a word in the rest. `handle` is the UPI handle the money
 * went to or came from, where the bank prints one: nobody typed it, so it counts on money received too.
 */
export function categoryOf(name: string, said: string, code: string | null, handle = ""): Named {
  const b = brandOf(name);
  // a company that only carries the payment: what its handle names was what was paid for
  const through = b && carries(b.category) && handle !== "" ? throughHandle(b, handle) : null;
  if (through) return { ...through, why: "handle" };
  if (b) return { brand: b.name, category: b.category, why: "brand" };
  for (const text of [tidy(name), tidy(said)]) {
    if (text === "") continue;
    const w = WORDS.find(([, re]) => re.test(text));
    if (w) return { brand: null, category: w[0], why: "words" };
  }
  const byCode = categoryOfCode(code);
  return { brand: null, category: byCode, why: byCode ? "code" : null };
}
