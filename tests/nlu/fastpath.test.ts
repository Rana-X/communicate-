import { describe, expect, it } from "vitest";
import { fastPath, normalize } from "../../src/nlu/fastpath.js";

describe("normalize", () => {
  it("strips diacritics, case, edge punctuation and extra spaces", () => {
    expect(normalize("  Sí!!  ")).toBe("si");
    expect(normalize("si 👍")).toBe("si");
    expect(normalize("NÚMERO   equivocado?")).toBe("numero equivocado");
  });
  it("keeps a leading $", () => expect(normalize(" $24.50 la hora. ")).toBe("$24.50 la hora"));
});

describe("fastPath keywords (whole message, any state)", () => {
  it.each(["STOP", "stop.", "  Alto ", "BAJA", "Baja!"])("%s is STOP anywhere", (b) =>
    expect(fastPath(b, "ASK_WAGE")).toEqual({ type: "STOP" }),
  );
  it.each(["stopall", "UNSUBSCRIBE", "cancel", "end", "quit", "PARAR", "Cancelar"])("%s is STOP (R16 incl.)", (b) =>
    expect(fastPath(b, null)).toEqual({ type: "STOP" }),
  );
  it.each(["me dieron de baja", "stop texting my cousin", "no stop"])("%s is not STOP", (b) =>
    expect(fastPath(b, "ASK_EMPLOYED")?.type).not.toBe("STOP"),
  );
  it.each(["START", "unstop", "Empezar", "VOLVER"])("%s is START", (b) =>
    expect(fastPath(b, "OPTED_OUT")).toEqual({ type: "START" }),
  );
  it.each(["HELP", "info", "Ayuda?"])("%s is HELP", (b) => expect(fastPath(b, "ASK_HOW")).toEqual({ type: "HELP" }));
  it("'volver a trabajar' is not START", () => expect(fastPath("volver a trabajar", "IDLE")).toBeNull());
});

describe("fastPath merged bubbles (debounce joins with \\n)", () => {
  it.each(["STOP\nplease", "sí\nALTO", "STOP\nSTOP", "ok\nSTOP", "Baja!\r\nthanks", "start\nSTOP"])(
    "%j is STOP (any line exactly a keyword)",
    (b) => expect(fastPath(b, "ASK_EMPLOYED")).toEqual({ type: "STOP" }),
  );
  it("STOP on one line beats crisis words on another", () =>
    expect(fastPath("I feel unsafe\nstop", "ASK_HOW")).toEqual({ type: "STOP" }));
  it.each([
    ["hola\nSTART", "START"],
    ["hi\nayuda", "HELP"],
  ] as const)("%j is %s", (b, t) => expect(fastPath(b, "OPTED_OUT")).toEqual({ type: t }));
  it("crisis beats a HELP line", () => expect(fastPath("help\nI want to die", "ASK_HOW")).toEqual({ type: "CRISIS" }));
  it.each(["no stop\nplease", "stop texting\nmy cousin", "me dieron\nde baja ok"])("%j is not STOP (no line is only a keyword)", (b) =>
    expect(fastPath(b, "ASK_EMPLOYED")?.type).not.toBe("STOP"),
  );
  it("other rules stay whole-message: 'si\\n24' is not YES", () => expect(fastPath("si\n24", "ASK_EMPLOYED")).toBeNull());
});

describe("fastPath crisis (substring, any state)", () => {
  it.each(["I want to hurt myself", "me quiero morir", "I'm getting evicted tonight", "no tengo dónde dormir", "Quiero hacerme daño", "me quiero matar", "I want to kill my self", "homeless tonight"])(
    "%s is CRISIS",
    (b) => expect(fastPath(b, "ASK_HOW")).toEqual({ type: "CRISIS" }),
  );
  it("crisis wins over state-aware parsing", () =>
    expect(fastPath("yes I feel unsafe", "ASK_EMPLOYED")).toEqual({ type: "CRISIS" }));
  it("STOP beats crisis words only when the whole message is STOP", () =>
    expect(fastPath("STOP", "ASK_HOW")).toEqual({ type: "STOP" }));
});

describe("fastPath wrong number (whole message)", () => {
  it.each(["Who is this?", "número equivocado", "who's this", "¿Quién eres?"])("%s is WRONG_NUMBER", (b) =>
    expect(fastPath(b, "ASK_EMPLOYED")).toEqual({ type: "WRONG_NUMBER" }),
  );
  it("partial wrong-number phrase is not matched", () =>
    expect(fastPath("who is this new manager lol", "ASK_EMPLOYED")).toBeNull());
});

describe("fastPath state-aware", () => {
  it.each(["Sí!!", "si 👍", "SI", "yes", "1", "ok", "Claro"])("%s is YES in ASK_EMPLOYED", (b) =>
    expect(fastPath(b, "ASK_EMPLOYED")).toEqual({ type: "YES" }),
  );
  it.each(["no", "Nope", "2"])("%s is NO in ASK_CONSENT", (b) =>
    expect(fastPath(b, "ASK_CONSENT")).toEqual({ type: "NO" }),
  );
  it("yes outside a yes/no state is null", () => expect(fastPath("yes", "ASK_WAGE")).toBeNull());
  it("'1' is CHOICE in OFFER, not YES", () => expect(fastPath("1", "OFFER")).toEqual({ type: "CHOICE", option: 1 }));
  it.each([
    ["3", "IDLE", 3],
    ["2", null, 2],
  ] as const)("'%s' is CHOICE in %s", (b, s, o) => expect(fastPath(b, s)).toEqual({ type: "CHOICE", option: o }));
  it("'4' is not a CHOICE", () => expect(fastPath("4", "OFFER")).toBeNull());
  it("'1' in ASK_HOW is neither choice nor yes", () => expect(fastPath("1", "ASK_HOW")).toBeNull());
  it.each([
    ["24", 2400],
    ["$24", 2400],
    ["24/hr", 2400],
    ["$24.50 la hora", 2450],
    ["22 an hour", 2200],
    ["18 por hora", 1800],
    ["$19.5/hour", 1950],
  ] as const)("%s is a wage in ASK_WAGE", (b, c) => expect(fastPath(b, "ASK_WAGE")).toEqual({ type: "WAGE", cents: c }));
  it("'1900 every two weeks' is not a wage", () => expect(fastPath("1900 every two weeks", "ASK_WAGE")).toBeNull());
  it.each(["$900 a week", "24 and 30 hours", "about 24", "1900"])("%s is not a bare hourly wage", (b) =>
    expect(fastPath(b, "ASK_WAGE")).toBeNull(),
  );
  it.each(["40 hrs", "32 h", "40 hour", "40 horas", "24hr", "40 hours"])("hours count %s is never a wage", (b) =>
    expect(fastPath(b, "ASK_WAGE")).toBeNull(),
  );
  it.each([
    ["24 per hr", 2400],
    ["$24 / hour", 2400],
    ["20 dollars an hour", 2000],
  ] as const)("%s is still a wage", (b, c) => expect(fastPath(b, "ASK_WAGE")).toEqual({ type: "WAGE", cents: c }));
  it("a bare number outside ASK_WAGE is not a wage", () => expect(fastPath("24", "ASK_EMPLOYED")).toBeNull());
  it("free text returns null", () => expect(fastPath("sí, sigo en Tartine, $24", "ASK_EMPLOYED")).toBeNull());
});
