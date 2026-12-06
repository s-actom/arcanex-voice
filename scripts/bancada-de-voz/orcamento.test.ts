/** Budget cap with and without open reservations. */
import { describe, expect, it } from "vitest";
import { Orcamento } from "./orcamento";

describe("Orcamento", () => {
  it("counts open reservations as spent and replaces estimates with actual cost on close", () => {
    const o = new Orcamento(10);
    const a = o.reservar(4, "a");
    const b = o.reservar(4, "b");
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    // With 4 + 4 in flight, a third reservation of 4 does not fit even though no calls have
    // settled.
    expect(o.gasto).toBe(0);
    expect(o.reservar(4, "c")).toBeNull();
    a?.fechar(1);
    b?.fechar(1);
    expect(o.gasto).toBe(2);
    expect(o.porServico()).toEqual([["a", 1], ["b", 1]]);
    // Releasing the reservations frees capacity.
    expect(o.cabe(8)).toBe(true);
    expect(o.cabe(8.5)).toBe(false);
  });

  it("does not double-count closing or change spend after a denied reservation", () => {
    const o = new Orcamento(1);
    const r = o.reservar(1, "a");
    r?.fechar(0.5);
    r?.fechar(0.5);
    expect(o.gasto).toBe(0.5);
    expect(o.reservar(0.6, "a")).toBeNull();
    expect(o.cabe(0.5)).toBe(true);
  });

  it("stops new reservations after actual cost exceeds the worst case and reports the overage", () => {
    const o = new Orcamento(10);
    const emVoo = o.reservar(1, "a");
    const outra = o.reservar(1, "a");
    emVoo?.fechar(1.5);
    expect(o.excesso).toBeCloseTo(0.5, 12);
    expect(o.gasto).toBeCloseTo(1.5, 12);
    // The cap still has room, but an estimate was exceeded, so stop new work.
    expect(o.cabe(1)).toBe(true);
    expect(o.reservar(1, "a")).toBeNull();
    // Close the existing in-flight request normally and count only the amount above its reserve.
    outra?.fechar(0.2);
    expect(o.excesso).toBeCloseTo(0.5, 12);
    expect(o.gasto).toBeCloseTo(1.7, 12);
  });

  it("does not treat cost equal to the reservation as an overage", () => {
    const o = new Orcamento(1);
    o.reservar(0.5)?.fechar(0.5);
    expect(o.excesso).toBe(0);
    expect(o.reservar(0.5)).not.toBeNull();
  });

  it("rejects an invalid cap before starting", () => {
    expect(() => new Orcamento(Number.NaN)).toThrow(RangeError);
    expect(() => new Orcamento(-1)).toThrow(RangeError);
  });
});
