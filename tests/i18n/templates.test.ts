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
      "Hola Maria, soy Sam. ¡Ya pasaron 3 meses desde tu graduación! ¿Sigues trabajando en Sunrise Bakery? Responde SÍ o NO.",
    );
  });
});
