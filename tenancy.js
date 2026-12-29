export const ROLES = ['viewer', 'reviewer', 'operator', 'project_admin', 'org_admin'];

const ROLE_RANK = Object.freeze({
  viewer: 1,
  reviewer: 2,
  operator: 3,
  project_admin: 4,
  org_admin: 5,
});

export const DEFAULT_ORG_ID = 'default';
export const DEFAULT_PROJECT_ID = 'default';

export function isValidRole(role) {
  return typeof role === 'string' && Object.hasOwn(ROLE_RANK, role);
}

export function roleAtLeast(role, minimum) {
  return (ROLE_RANK[role] ?? 0) >= (ROLE_RANK[minimum] ?? Infinity);
}

export function canRunTests(role) {
  return roleAtLeast(role, 'operator');
}

export function canTagReports(role) {
  return roleAtLeast(role, 'reviewer');
}

export function canDeleteReports(role) {
  return roleAtLeast(role, 'operator');
}

export function canReadAudit(role) {
  return roleAtLeast(role, 'operator');
}

export function canManageOrg(role) {
  return roleAtLeast(role, 'operator');
}

export function canManageMemberships(role) {
  return roleAtLeast(role, 'project_admin') || role === 'operator';
}

export function effectiveOrgId(identity) {
  return identity?.orgId || identity?.tenant || DEFAULT_ORG_ID;
}

export class ForbiddenError extends Error {
  constructor(message = 'Access denied for this organisation.') {
    super(message);
    this.status = 403;
  }
}

export function assertOrgAccess(identity, targetOrgId) {
  if (!identity) throw new ForbiddenError('Authentication required.');
  const actorOrg = effectiveOrgId(identity);
  if (!targetOrgId || actorOrg !== targetOrgId) {
    throw new ForbiddenError('Cannot access resources belonging to another organisation.');
  }
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/;
const ACTOR_RE = /^[A-Za-z0-9._-]{1,48}$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function validateOrgInput(input, { partial = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('Expected an organisation object.');
  }
  const out = {};
  if (!partial || input.slug !== undefined) {
    if (typeof input.slug !== 'string' || !SLUG_RE.test(input.slug)) {
      throw Error('Organisation slug must be lowercase letters, digits, or dashes (1–48 chars).');
    }
    out.slug = input.slug;
  }
  if (!partial || input.name !== undefined) {
    if (typeof input.name !== 'string' || !NAME_RE.test(input.name.trim())) {
      throw Error('Organisation name must be 1–80 valid characters.');
    }
    out.name = input.name.trim();
  }
  if (input.customerRef !== undefined) {
    if (typeof input.customerRef !== 'string' || input.customerRef.length > 64) {
      throw Error('Customer reference must be at most 64 characters.');
    }
    out.customerRef = input.customerRef.trim();
  }
  if (input.retentionCount !== undefined) {
    if (!Number.isInteger(input.retentionCount) || input.retentionCount < 5 || input.retentionCount > 500) {
      throw Error('retentionCount must be an integer from 5 to 500.');
    }
    out.retentionCount = input.retentionCount;
  }
  if (input.retentionDays !== undefined) {
    if (!Number.isInteger(input.retentionDays) || input.retentionDays < 7 || input.retentionDays > 3650) {
      throw Error('retentionDays must be an integer from 7 to 3650.');
    }
    out.retentionDays = input.retentionDays;
  }
  if (input.branding !== undefined) {
    out.branding = validateBranding(input.branding);
  }
  return out;
}

export function validateBranding(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('Branding must be an object.');
  }
  const out = {};
  if (input.displayName !== undefined) {
    if (typeof input.displayName !== 'string' || input.displayName.length > 80) {
      throw Error('Branding displayName must be at most 80 characters.');
    }
    out.displayName = input.displayName.trim();
  }
  if (input.primaryColor !== undefined) {
    if (typeof input.primaryColor !== 'string' || !HEX_COLOR_RE.test(input.primaryColor)) {
      throw Error('Branding primaryColor must be a #RRGGBB hex color.');
    }
    out.primaryColor = input.primaryColor;
  }
  if (input.footerNote !== undefined) {
    if (typeof input.footerNote !== 'string' || input.footerNote.length > 160) {
      throw Error('Branding footerNote must be at most 160 characters.');
    }
    out.footerNote = input.footerNote.trim();
  }
  return out;
}

export function validateProjectInput(input, { partial = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('Expected a project object.');
  }
  const out = {};
  if (!partial || input.slug !== undefined) {
    if (typeof input.slug !== 'string' || !SLUG_RE.test(input.slug)) {
      throw Error('Project slug must be lowercase letters, digits, or dashes (1–48 chars).');
    }
    out.slug = input.slug;
  }
  if (!partial || input.name !== undefined) {
    if (typeof input.name !== 'string' || !NAME_RE.test(input.name.trim())) {
      throw Error('Project name must be 1–80 valid characters.');
    }
    out.name = input.name.trim();
  }
  if (input.description !== undefined) {
    if (typeof input.description !== 'string' || input.description.length > 240) {
      throw Error('Project description must be at most 240 characters.');
    }
    out.description = input.description.trim();
  }
  if (input.slo !== undefined) {
    out.slo = validateSlo(input.slo);
  }
  return out;
}

export function validateSlo(slo) {
  if (!slo || typeof slo !== 'object' || Array.isArray(slo)) {
    throw Error('SLO must be an object.');
  }
  const out = {};
  if (slo.p95Ms !== undefined) {
    if (!Number.isInteger(slo.p95Ms) || slo.p95Ms < 1 || slo.p95Ms > 10000) {
      throw Error('SLO p95Ms must be an integer from 1 to 10000.');
    }
    out.p95Ms = slo.p95Ms;
  }
  if (slo.errorRatePct !== undefined) {
    if (typeof slo.errorRatePct !== 'number' || !Number.isFinite(slo.errorRatePct) || slo.errorRatePct < 0 || slo.errorRatePct > 100) {
      throw Error('SLO errorRatePct must be a number from 0 to 100.');
    }
    out.errorRatePct = +slo.errorRatePct.toFixed(2);
  }
  if (slo.availabilityPct !== undefined) {
    if (
      typeof slo.availabilityPct !== 'number' ||
      !Number.isFinite(slo.availabilityPct) ||
      slo.availabilityPct < 0 ||
      slo.availabilityPct > 100
    ) {
      throw Error('SLO availabilityPct must be a number from 0 to 100.');
    }
    out.availabilityPct = +slo.availabilityPct.toFixed(3);
  }
  return out;
}

export function validateMembershipInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('Expected a membership object.');
  }
  if (typeof input.actor !== 'string' || !ACTOR_RE.test(input.actor)) {
    throw Error('Actor must be 1–48 alphanumeric, dot, dash, or underscore characters.');
  }
  if (!isValidRole(input.role)) {
    throw Error('Role must be one of: ' + ROLES.join(', ') + '.');
  }
  if (input.projectId != null && (typeof input.projectId !== 'string' || !input.projectId.length || input.projectId.length > 64)) {
    throw Error('Invalid projectId.');
  }
  return { actor: input.actor, role: input.role, projectId: input.projectId ?? null };
}

export function validateReportMetaInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('Expected report metadata object.');
  }
  const out = {};
  if (input.releaseTag !== undefined) {
    if (typeof input.releaseTag !== 'string' || input.releaseTag.length > 48 || (input.releaseTag && !TAG_RE.test(input.releaseTag))) {
      throw Error('releaseTag must be up to 32 valid characters (letters, digits, ., _, :, -).');
    }
    out.releaseTag = input.releaseTag;
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > 10 || !input.tags.every((t) => typeof t === 'string' && TAG_RE.test(t))) {
      throw Error('tags must be an array of up to 10 valid tag strings.');
    }
    out.tags = [...new Set(input.tags)];
  }
  if (input.notes !== undefined) {
    if (typeof input.notes !== 'string' || input.notes.length > 500) {
      throw Error('notes must be at most 500 characters.');
    }
    out.notes = input.notes.trim();
  }
  if (input.isBaseline !== undefined) {
    if (typeof input.isBaseline !== 'boolean') {
      throw Error('isBaseline must be a boolean.');
    }
    out.isBaseline = input.isBaseline;
  }
  if (input.projectId !== undefined) {
    if (typeof input.projectId !== 'string' || !input.projectId.length || input.projectId.length > 64) {
      throw Error('Invalid projectId.');
    }
    out.projectId = input.projectId;
  }
  return out;
}

export function validateScheduleInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('Expected a schedule object.');
  }
  if (typeof input.name !== 'string' || !NAME_RE.test(input.name.trim())) {
    throw Error('Schedule name must be 1–80 valid characters.');
  }
  if (!['daily', 'weekly', 'monthly'].includes(input.cadence)) {
    throw Error('Schedule cadence must be daily, weekly, or monthly.');
  }
  if (!['html', 'json', 'csv'].includes(input.format)) {
    throw Error('Schedule format must be html, json, or csv.');
  }
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const projectId =
    typeof input.projectId === 'string' && input.projectId.length && input.projectId.length <= 64
      ? input.projectId
      : DEFAULT_PROJECT_ID;
  return { name: input.name.trim(), cadence: input.cadence, format: input.format, enabled, projectId };
}
