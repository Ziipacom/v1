export type RegistrationRequirements = {
  contract: 'eligibility-v2';
  policy_version: string;
  minimum_age: 13 | 18;
};

export function shouldConfirmPortalAge(
  requestedMode: string | null,
  member: { age_band?: string; teen_restricted?: boolean } | null,
) {
  return requestedMode === 'confirm-age' && member?.teen_restricted === true && member.age_band === 'unknown';
}

export function parseRegistrationRequirements(value: unknown): RegistrationRequirements {
  if (value && typeof value === 'object' && 'contract' in value && value.contract === 'eligibility-v2'
      && 'policy_version' in value && typeof value.policy_version === 'string'
      && /^\d{4}-\d{2}-\d{2}$/.test(value.policy_version) && 'minimum_age' in value
      && (value.minimum_age === 13 || value.minimum_age === 18)) {
    return { contract: value.contract, policy_version: value.policy_version, minimum_age: value.minimum_age };
  }
  throw new Error('Account creation is temporarily unavailable. Please try again.');
}

export function checkBirthday(value: FormDataEntryValue | null, minimumAge: number, now = new Date()) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return 'invalid';
  const birthday = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(birthday.getTime()) || birthday.getUTCFullYear() < 1
      || birthday.toISOString().slice(0, 10) !== value || birthday > now) {
    return 'invalid';
  }
  const beforeBirthday = now.toISOString().slice(5, 10) < value.slice(5);
  const age = now.getUTCFullYear() - birthday.getUTCFullYear() - Number(beforeBirthday);
  return age >= minimumAge ? 'eligible' : 'ineligible';
}
