/** Role names recognized by the Phase 1 orchestrator. */
export const ROLES = Object.freeze(['explore', 'planner', 'gate', 'work', 'check', 'reviewer']);

function strings(value, label) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new TypeError(`${label} must be an array of nonempty strings`);
  }
  return [...new Set(value)];
}

/** Choose a model from an ordered allowlist with per-role preferences and exclusions. */
export class RoleRouter {
  #models;
  #policies = new Map();

  constructor({ models, policies = {}, strict = true }) {
    this.#models = strings(models, 'models');
    if (!this.#models.length) throw new TypeError('At least one model is required');
    if (typeof strict !== 'boolean') throw new TypeError('strict must be a boolean');
    for (const role of Object.keys(policies)) {
      if (!ROLES.includes(role)) throw new TypeError(`Unknown role: ${role}`);
    }
    for (const role of ROLES) {
      const {
        allowedModels = this.#models,
        preferredModels = [],
        avoidSameModelAs = role === 'reviewer' ? ['work'] : [],
        strict: roleStrict = strict,
      } = policies[role] ?? {};
      const avoid = strings(avoidSameModelAs, `${role}.avoidSameModelAs`);
      if (avoid.some(other => !ROLES.includes(other)) || typeof roleStrict !== 'boolean') {
        throw new TypeError(`Invalid policy for role: ${role}`);
      }
      const allowed = strings(allowedModels, `${role}.allowedModels`);
      const preferred = strings(preferredModels, `${role}.preferredModels`);
      const candidates = [...new Set([...preferred, ...this.#models])].filter(
        model => allowed.includes(model) && this.#models.includes(model));
      this.#policies.set(role, { candidates, avoid, strict: roleStrict });
    }
  }

  /** Return a model, a warning for a relaxed exclusion, or a policy violation. */
  route(role, assignedModels = {}) {
    const policy = this.#policies.get(role);
    if (!policy) throw new TypeError(`Unknown role: ${role}`);
    const { candidates } = policy;
    if (!candidates.length) {
      return { model: null, violation: { code: 'NO_ALLOWED_MODEL', message: `No allowed model for ${role}` } };
    }
    const exclusions = [];
    for (const [other, otherPolicy] of this.#policies) {
      const forward = policy.avoid.includes(other);
      const reverse = otherPolicy.avoid.includes(role);
      if ((forward || reverse) && Object.hasOwn(assignedModels, other)) {
        exclusions.push({
          role: other,
          model: assignedModels[other],
          strict: (forward && policy.strict) || (reverse && otherPolicy.strict),
        });
      }
    }
    const model = candidates.find(candidate => !exclusions.some(entry => entry.model === candidate));
    if (model !== undefined) return { model };

    const fallback = candidates.find(candidate => !exclusions.some(entry => entry.strict && entry.model === candidate));
    const conflicts = exclusions.filter(entry => fallback === undefined ? entry.strict : entry.model === fallback);
    const issue = {
      code: 'MODEL_SEPARATION',
      message: `No allowed model for ${role} satisfies separation from ${conflicts.map(entry => entry.role).join(', ')}`,
    };
    return fallback === undefined ? { model: null, violation: issue } : { model: fallback, warning: issue };
  }
}
