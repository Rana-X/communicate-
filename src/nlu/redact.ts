/**
 * Strip phones, emails, URLs and street addresses from reply text before it reaches the LLM.
 * Names cannot be removed reliably (employer and coworker names are the answer), so the real
 * guarantee is: we never ADD identity. No stored name, phone, cohort or id goes in the prompt.
 * TODO: implement. See docs/design.md.
 */
export {};
