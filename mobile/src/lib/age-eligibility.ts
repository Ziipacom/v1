export type AgeBand = "13-15" | "16-17" | "18+" | "unknown";

export type RegistrationRequirements = {
  contract: "eligibility-v2";
  policy_version: string;
  minimum_age: 13 | 18;
};

export type AgeDeclaration = {
  eligibility_contract: "eligibility-v2";
  date_of_birth: string;
  accepted_policies: true;
  policy_version: string;
};

export function registrationRequirements(value: unknown): RegistrationRequirements | null {
  if (!value || typeof value !== "object") return null;
  const { contract, policy_version, minimum_age } = value as Partial<RegistrationRequirements>;
  if (
    contract !== "eligibility-v2" ||
    typeof policy_version !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(policy_version) ||
    (minimum_age !== 13 && minimum_age !== 18)
  ) return null;
  return { contract, policy_version, minimum_age };
}

export function ageDeclaration(
  requirements: RegistrationRequirements,
  dateOfBirth: string,
  accepted: boolean,
  now = new Date(),
): AgeDeclaration {
  const value = dateOfBirth.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error("Enter your date of birth as YYYY-MM-DD.");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dayNow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const entry = new Date(value + "T00:00:00Z");
  if (
    year === 0 ||
    entry.getUTCFullYear() !== year ||
    entry.getUTCMonth() !== month - 1 ||
    entry.getUTCDate() !== day ||
    entry.getTime() > dayNow
  ) throw new Error("Enter a valid date of birth.");
  const birthdayPending =
    now.getUTCMonth() < month - 1 ||
    (now.getUTCMonth() === month - 1 && now.getUTCDate() < day);
  const age = now.getUTCFullYear() - year - Number(birthdayPending);
  if (age < requirements.minimum_age) {
    throw new Error("You don’t meet the age requirement for a Ziipa account.");
  }
  if (!accepted) throw new Error("Accept the terms and community rules to continue.");
  return {
    eligibility_contract: requirements.contract,
    date_of_birth: value,
    accepted_policies: true,
    policy_version: requirements.policy_version,
  };
}

/** Follow the server rollout decision and treat incomplete or contradictory identity as restricted. */
export function requiresPrivateWorkspace(
  user: { age_band?: AgeBand; teen_restricted?: boolean } | null | undefined,
): boolean {
  return !!user && (
    user.teen_restricted !== false ||
    (user.age_band !== "18+" && user.age_band !== "unknown")
  );
}

export function canEditPrivateCreation(
  item: { creator_id?: number; visibility?: string; demo?: boolean } | null | undefined,
  userId: number | undefined,
): boolean {
  return !!item && !!userId && item.creator_id === userId && item.visibility === "draft" && !item.demo;
}
