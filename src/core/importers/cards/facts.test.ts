// What a card statement's facts look like as an import records them, and back. Invented figures.
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { cardFactsOfParams, cardFactsParam, printedPoints, type CardFacts } from "./facts";

describe("a card statement's facts", () => {
  const facts: CardFacts = {
    date: "2026-03-18",
    product: "Sample Rewards Card",
    rewards: [
      { programme: "Sample Points", unit: "points", opening: D("1200"), earned: D("340"), redeemed: D("0"), adjusted: D("40"), closing: D("1500"), expiring: D("0"), earnedInAll: D("5200"), bonusTotal: D("80"), bonus: [{ label: "Reward Points_on_Grocery", points: D("120") }, { label: "Rev Reward Points_on_Grocery", points: D("-40") }] },
      { unit: "money", earned: D("250.50"), earnedOver: { from: "2026-02-01", to: "2026-02-28" } },
      { programme: "Other Points", unit: "points", closing: D("900"), balanceOn: "2026-03-12" },
    ],
    given: [{ kind: "cashback", amount: D("0") }, { kind: "fuelWaiver", amount: D("20"), inAll: D("310") }],
  };

  it("are recorded as text and read back the same, with nothing absent written", () => {
    const params = { card: cardFactsParam(facts) };
    expect(JSON.parse(JSON.stringify(params))).toEqual(params);
    const back = cardFactsOfParams(JSON.parse(JSON.stringify(params)) as Record<string, unknown>)!;
    expect(cardFactsParam(back)).toEqual(params.card);
    expect(back.rewards![0]!.earned!.toFixed()).toBe("340");
    expect(back.rewards![0]!.bonus!.map((b) => [b.label, b.points.toFixed()])).toEqual([["Reward Points_on_Grocery", "120"], ["Rev Reward Points_on_Grocery", "-40"]]);
    expect(back.rewards![2]).toEqual({ programme: "Other Points", unit: "points", closing: D("900"), balanceOn: "2026-03-12" });
    expect(Object.keys((params.card.rewards as Record<string, unknown>[])[1]!)).toEqual(["unit", "earned", "earnedOver"]);
  });

  it("an import that recorded none, or something else under the key, has none; a part that does not read is left out", () => {
    expect(cardFactsOfParams({})).toBeNull();
    expect(cardFactsOfParams(null)).toBeNull();
    expect(cardFactsOfParams({ card: "x" })).toBeNull();
    expect(cardFactsOfParams({ card: { date: "18 Mar" } })).toBeNull();
    expect(cardFactsOfParams({ card: { date: "2026-03-18", rewards: [{ unit: "miles", earned: "5" }, { unit: "points", earned: "five", closing: "7" }], given: [{ kind: "gift", amount: "1" }] } })).toEqual({ date: "2026-03-18", rewards: [{ unit: "points", closing: D("7") }] });
  });

  it("the points printed beside a row are read however the issuer writes them", () => {
    expect(printedPoints({ "Reward Points": "44" })!.toFixed()).toBe("44");
    expect(printedPoints({ "Reward Points": "+20" })!.toFixed()).toBe("20");
    expect(printedPoints({ "Reward Points": "+ 1,234" })!.toFixed()).toBe("1234");
    expect(printedPoints({ "Reward Points": "-32" })!.toFixed()).toBe("-32");
    expect(printedPoints({ "Reward Points": "0" })!.toFixed()).toBe("0");
    for (const raw of [null, undefined, {}, { "Reward Points": "" }, { "Reward Points": "n/a" }, { "Reward Points": 44 }]) expect(printedPoints(raw)).toBeNull();
  });
});
