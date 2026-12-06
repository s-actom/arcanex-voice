import { describe, expect, it } from "vitest";
import { analystFieldsSchema, analystObjectionsOf, analystObjectionsSchema } from "./analysts";

const objection = (key: string, extra: Record<string, unknown> = {}) => ({ key, label: "Preço", guidance: "Reforce o que está incluso; não ofereça desconto.", ...extra });
const valid = { name: "Jev", decisionModel: "simulated", temperature: true, objections: [objection("price")] };

describe("analystFieldsSchema", () => {
  it("accepts the analyst from section 3.1 and trims the text fields", () => {
    const parsed = analystFieldsSchema.parse({ ...valid, name: "  Jev  ", objections: [objection("price", { label: " Preço ", guidance: " Reforce. " })] });
    expect(parsed).toEqual({ name: "Jev", decisionModel: "simulated", temperature: true, objections: [{ key: "price", label: "Preço", guidance: "Reforce." }] });
  });

  it("nome de 1 a 40 caracteres", () => {
    expect(analystFieldsSchema.safeParse({ ...valid, name: "x".repeat(40) }).success).toBe(true);
    for (const name of ["", "   ", "x".repeat(41)]) expect(analystFieldsSchema.safeParse({ ...valid, name }).success).toBe(false);
  });

  it("allows 0 to 8 objections", () => {
    expect(analystFieldsSchema.safeParse({ ...valid, objections: [] }).success).toBe(true);
    const eight = Array.from({ length: 8 }, (_, i) => objection(`o${i}`));
    expect(analystFieldsSchema.safeParse({ ...valid, objections: eight }).success).toBe(true);
    expect(analystFieldsSchema.safeParse({ ...valid, objections: [...eight, objection("o8")] }).success).toBe(false);
  });

  it("requires a unique key matching ^[a-z0-9_]{1,30}$ other than none", () => {
    for (const key of ["a", "preco_alto", "x".repeat(30), "0_9"]) expect(analystObjectionsSchema.safeParse([objection(key)]).success).toBe(true);
    for (const key of ["", "Preço", "preco-alto", "preco alto", "PRICE", "x".repeat(31), "none"]) {
      expect(analystObjectionsSchema.safeParse([objection(key)]).success, key).toBe(false);
    }
    expect(analystObjectionsSchema.safeParse([objection("price"), objection("price", { label: "Outro" })]).success).toBe(false);
  });

  it("requires a nonempty label up to 60 characters and nonempty guidance up to 280 characters", () => {
    expect(analystObjectionsSchema.safeParse([objection("p", { label: "x".repeat(60), guidance: "y".repeat(280) })]).success).toBe(true);
    for (const extra of [{ label: "x".repeat(61) }, { guidance: "y".repeat(281) }, { label: " " }, { guidance: "" }]) {
      expect(analystObjectionsSchema.safeParse([objection("p", extra)]).success, JSON.stringify(extra)).toBe(false);
    }
  });
});

describe("analystObjectionsOf", () => {
  it("returns saved objections that satisfy the rule", () => {
    expect(analystObjectionsOf([objection("price")])).toEqual([objection("price")]);
  });

  it("treats an invalid row as having no objections and returns no invalid text", () => {
    for (const stored of [null, undefined, "price", {}, [objection("none")], [objection("price", { guidance: "y".repeat(281) })], [{ key: "price" }]]) {
      expect(analystObjectionsOf(stored)).toEqual([]);
    }
  });
});
