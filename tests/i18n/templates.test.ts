import { describe, expect, it } from "vitest";
import { en } from "../../src/i18n/en.js";
import { es } from "../../src/i18n/es.js";
import { render, type TemplateId, type TemplateVars } from "../../src/i18n/index.js";

const ids = Object.keys(en) as TemplateId[];
const vars: TemplateVars = { name: "Maria", staff: "Sam", org: "Farming Hope", staffPhone: "(415) 555-0100", employer: "Sunrise Bakery", months: "3 months" };

describe("templates", () => {
  it("has every template in both languages", () => {
    expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort());
  });

  it.each(ids)("%s renders with no leftover placeholders in en and es", (id) => {
    for (const l of ["en", "es"] as const) expect(render(id, l, vars)).not.toMatch(/\{\w+\}/);
  });

  it("throws when a placeholder has no value", () => {
    expect(() => render("checkin_ask", "en", { ...vars, employer: undefined as unknown as string })).toThrow();
  });

  it("keeps every text under 400 characters", () => {
    for (const id of ids) for (const l of ["en", "es"] as const) expect(render(id, l, vars).length).toBeLessThan(400);
  });

  it("never mentions record, custody or recovery (neutral lock screen)", () => {
    for (const t of [...Object.values(en), ...Object.values(es)])
      expect(t).not.toMatch(/parole|prison|jail|incarcerat|record|recovery|shelter|c[aá]rcel|prisi[oó]n|antecedentes|libertad condicional/i);
  });

  it("offers STOP in the consent ask and nudge2 offers 1/2", () => {
    expect(en.consent_ask).toMatch(/STOP/);
    expect(es.consent_ask).toMatch(/ALTO/);
    expect(es.nudge2).toMatch(/1 sí \/ 2 no/);
  });

  it("check-in asks name the time since graduation; the open ask names no employer", () => {
    expect(en.checkin_ask).toMatch(/\{months\} since you graduated/);
    expect(en.checkin_ask_open).not.toMatch(/\{employer\}/);
  });

  it("crisis text gives 988 and says the line is not watched 24/7", () => {
    expect(en.crisis).toMatch(/988/);
    expect(en.crisis).toMatch(/24\/7/);
    expect(es.crisis).toMatch(/988/);
  });

  it("substitutes values and picks the language", () => {
    expect(render("checkin_ask", "es", { ...vars, months: "3 meses" })).toBe(
      "Hola Maria, soy Sam. ¡Ya hace 3 meses que te graduaste! ¿Sigues trabajando en Sunrise Bakery? Responde SÍ o NO.",
    );
  });

  it("ES check-in reads right at one month (g1m)", () => {
    expect(render("checkin_ask", "es", { ...vars, months: "1 mes" })).toMatch(/¡Ya hace 1 mes que te graduaste!/);
    expect(render("checkin_ask_open", "es", { ...vars, months: "1 mes" })).toMatch(/¡Ya hace 1 mes que te graduaste!/);
  });

  it("open nudges name no employer and render without one", () => {
    const noEmployer = { ...vars, employer: "" };
    for (const id of ["nudge1_open", "nudge2_open"] as const) {
      expect(en[id]).not.toMatch(/\{employer\}/);
      expect(es[id]).not.toMatch(/\{employer\}/);
      for (const l of ["en", "es"] as const) expect(() => render(id, l, noEmployer)).not.toThrow();
    }
    expect(es.nudge2_open).toMatch(/1 sí \/ 2 no/);
    expect(en.nudge2_open).toMatch(/yes or no/i);
  });

  it("throws on a blank value for a key the template uses, allows it for unused keys", () => {
    expect(() => render("nudge1", "en", { ...vars, employer: "" })).toThrow(/\{employer\}/);
    expect(() => render("checkin_ask", "es", { ...vars, name: "  " })).toThrow(/\{name\}/);
    expect(render("stop_confirm", "en", { ...vars, months: "" })).not.toMatch(/\{\w+\}/);
  });

  it("ES crisis says the line is not watched 24 hours", () => {
    expect(es.crisis).toMatch(/24 horas/);
  });

  it("consent_retry asks YES/NO and offers STOP, in both languages", () => {
    expect(en.consent_retry).toMatch(/yes/i);
    expect(en.consent_retry).toMatch(/\bno\b/i);
    expect(en.consent_retry).toMatch(/STOP/);
    expect(es.consent_retry).toMatch(/SÍ/);
    expect(es.consent_retry).toMatch(/NO/);
    expect(es.consent_retry).toMatch(/ALTO/);
    expect(render("consent_retry", "es", { ...vars, months: "" })).toMatch(/^Perdón Maria/);
    expect(render("consent_retry", "en", { ...vars, months: "", employer: "" })).toMatch(/^Sorry Maria/);
  });

  it("ES stop confirm offers the Spanish re-subscribe word too", () => {
    expect(es.stop_confirm).toMatch(/VOLVER o START/);
  });
});
