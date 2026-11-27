/**
 * Regex fast-path, runs before any LLM call. Match the WHOLE trimmed message only:
 * "BAJA" alone = opt out, but "me dieron de baja" = "I was let go" and must reach the LLM.
 * STOP set: STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, ALTO, BAJA, PARAR, CANCELAR.
 * START set (re-subscribe): START, UNSTOP, VOLVER. HELP set: HELP, INFO, AYUDA.
 * "1/2/3" and sí/no are only meaningful in the state that asked for them (state-aware).
 * TODO: implement. See docs/design.md.
 */
export {};
