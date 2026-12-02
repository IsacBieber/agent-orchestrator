/** Role names recognized by the Phase 1 orchestrator. */
export const ROLES = Object.freeze(['explore', 'planner', 'gate', 'work', 'check', 'reviewer']);

function strings(value, label) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new TypeError(`${label} must be an array of nonempty strings`);
  }
  return [...new Set(value)];
}

function strictlySeparate(role, policy, other, otherPolicy) {
  return (policy.strict && policy.avoid.includes(other)) || (otherPolicy.strict && otherPolicy.avoid.includes(role));
}

function canAssign(domains, separate) {
  if (!domains.length) return true;
  const next = domains.reduce((fewest, entry) => entry[1].length < fewest[1].length ? entry : fewest);
  const [role, candidates] = next;
  const remaining = domains.filter(entry => entry !== next);
  // A role with more choices than remaining peers can always be assigned last.
  if (candidates.length > remaining.length) return canAssign(remaining, separate);
  return candidates.some(model => canAssign(remaining.map(([other, options]) =>
    [other, separate(role, other) ? options.filter(option => option !== model) : options]), separate));
}

/** Choose a model from an ordered allowlist with per-role preferences and exclusions. */
export class RoleRouter {
  #policies = new Map();

  constructor({ models, policies = {}, strict = true }) {
    const modelList = strings(models, 'models');
    if (!modelList.length) throw new TypeError('At least one model is required');
    const catalog = new Set(modelList);
    if (typeof strict !== 'boolean') throw new TypeError('strict must be a boolean');
    for (const role of Object.keys(policies)) {
      if (!ROLES.includes(role)) throw new TypeError(`Unknown role: ${role}`);
    }
    for (const role of ROLES) {
      const {
        allowedModels = modelList,
        preferredModels = [],
        avoidSameModelAs = role === 'reviewer' ? ['work'] : [],
        strict: roleStrict = strict,
      } = policies[role] ?? {};
      const avoid = strings(avoidSameModelAs, `${role}.avoidSameModelAs`);
      if (avoid.some(other => !ROLES.includes(other)) || typeof roleStrict !== 'boolean') {
        throw new TypeError(`Invalid policy for role: ${role}`);
      }
      const allowed = new Set(strings(allowedModels, `${role}.allowedModels`));
      const preferred = strings(preferredModels, `${role}.preferredModels`);
      const candidates = [...new Set([...preferred, ...modelList])].filter(
        model => allowed.has(model) && catalog.has(model));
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
          strict: strictlySeparate(role, policy, other, otherPolicy),
        });
      }
    }
    const allowed = candidates.filter(candidate => !exclusions.some(entry => entry.strict && entry.model === candidate));
    const available = allowed.length > 1 ? this.#preserveFutureChoices(role, allowed, assignedModels) : allowed;
    const model = available.find(candidate => !exclusions.some(entry => entry.model === candidate));
    if (model !== undefined) return { model };

    const fallback = available[0];
    const conflicts = exclusions.filter(entry => fallback === undefined ? entry.strict : entry.model === fallback);
    const issue = {
      code: 'MODEL_SEPARATION',
      message: `No allowed model for ${role} satisfies separation from ${conflicts.map(entry => entry.role).join(', ')}`,
    };
    return fallback === undefined ? { model: null, violation: issue } : { model: fallback, warning: issue };
  }

  #preserveFutureChoices(role, allowed, assignedModels) {
    const separate = (left, right) =>
      strictlySeparate(left, this.#policies.get(left), right, this.#policies.get(right));
    const unassigned = ROLES.filter(other => other !== role && !Object.hasOwn(assignedModels, other));
    const related = new Set([role]);
    for (const current of related) {
      for (const other of unassigned) {
        if (separate(current, other)) related.add(other);
      }
    }
    related.delete(role);
    if (!related.size) return allowed;

    const assignments = Object.entries(assignedModels).filter(([assigned]) => assigned !== role && this.#policies.has(assigned));
    const domains = [...related].map(other => [
      other,
      this.#policies.get(other).candidates.filter(candidate => !assignments.some(([assigned, model]) =>
        model === candidate && separate(other, assigned))),
    ]);
    // Broad domains can always avoid the current model and every already chosen peer.
    const constrained = domains.filter(([, options]) => options.length <= related.size);
    if (!constrained.length) return allowed;
    const viable = allowed.filter(model => canAssign(constrained.map(([other, options]) =>
      [other, separate(role, other) ? options.filter(option => option !== model) : options]), separate));
    if (viable.length) return viable;

    const unreserved = allowed.filter(model => !constrained.some(([other, options]) =>
      options.length === 1 && options[0] === model && separate(role, other)));
    return unreserved.length ? unreserved : allowed;
  }
}
