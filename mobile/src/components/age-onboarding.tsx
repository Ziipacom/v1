import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Check } from "lucide-react-native";
import { InfoTip } from "./info-tip";
import { Action, Field, Notice } from "./ui";
import { request } from "../lib/api";
import {
  ageDeclaration,
  registrationRequirements,
  type AgeDeclaration,
  type RegistrationRequirements,
} from "../lib/age-eligibility";
import { color, styles } from "../theme";

type Policy = "terms" | "privacy" | "community";
type Eligibility = RegistrationRequirements | "unavailable" | null;

export function AgeOnboarding({
  onContinue,
  onPolicy,
  busy,
  actionTitle = "Continue",
}: {
  onContinue: (declaration: AgeDeclaration) => void | Promise<void>;
  onPolicy: (policy: Policy) => void;
  busy?: boolean;
  actionTitle?: string;
}) {
  const [requirements, setRequirements] = useState<Eligibility>(null);
  const [attempt, setAttempt] = useState(0);
  const [birthDate, setBirthDate] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    void request<unknown>("/api/auth/registration-requirements")
      .then((value) => {
        if (current) setRequirements(registrationRequirements(value) ?? "unavailable");
      })
      .catch(() => {
        if (current) setRequirements("unavailable");
      });
    return () => { current = false; };
  }, [attempt]);

  async function proceed() {
    if (!requirements || requirements === "unavailable" || busy) return;
    try {
      setError("");
      const declaration = ageDeclaration(requirements, birthDate, accepted);
      await onContinue(declaration);
    } catch (failure) {
      setError((failure as Error).message);
    }
  }

  if (!requirements) {
    return <Text accessibilityLiveRegion="polite" style={styles.small}>Checking account requirements…</Text>;
  }
  if (requirements === "unavailable") {
    return <>
      <Notice text="Account setup is unavailable right now. Try again shortly." error />
      <Action title="Try again" secondary onPress={() => {
        setRequirements(null);
        setAttempt((value) => value + 1);
      }} />
    </>;
  }
  return <View style={{ gap: 12 }}>
    <Field
      label="Date of birth"
      help="Ziipa keeps an age range for account protections. Your birth date is not saved."
      placeholder="YYYY-MM-DD"
      value={birthDate}
      maxLength={10}
      autoCapitalize="none"
      autoCorrect={false}
      editable={!busy}
      keyboardType="number-pad"
      onChangeText={(input) => {
        const digits = input.replace(/[^0-9]/g, "").slice(0, 8);
        setBirthDate([digits.slice(0, 4), digits.slice(4, 6), digits.slice(6)].filter(Boolean).join("-"));
      }}
    />
    <View style={styles.row}>
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: accepted, disabled: !!busy }}
        disabled={busy}
        onPress={() => setAccepted(value => !value)}
        style={[styles.row, { flex: 1, minHeight: 44 }]}
      >
        <View style={{ width: 22, height: 22, borderWidth: 1, borderRadius: 6,
          borderColor: accepted ? color.purple : color.muted, alignItems: "center",
          justifyContent: "center", backgroundColor: accepted ? color.purple : "transparent" }}>
          {accepted && <Check size={16} color={color.onAccent} />}
        </View>
        <Text style={[styles.small, { flex: 1, color: color.text }]}>
          I agree to the Terms of Use and Community Rules, including the rules for Live.
        </Text>
      </Pressable>
      <InfoTip title="Live rules" content="Keep broadcasts and replays suitable for viewers aged 13 and up. No nudity, sexually explicit material or graphic violence. Get permission from anyone you show." />
    </View>
    <View style={[styles.row, { flexWrap: "wrap", rowGap: 0 }]}>
      {([["terms", "Terms of Use"], ["community", "Community Rules"], ["privacy", "Privacy Policy"]] as const).map(
        ([policy, label]) => <Pressable
          key={policy}
          accessibilityRole="link"
          onPress={() => onPolicy(policy)}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={[styles.small, { textDecorationLine: "underline" }]}>{label}</Text>
        </Pressable>,
      )}
    </View>
    {!!error && <Notice text={error} error />}
    <Action title={actionTitle} busy={busy} disabled={!accepted || birthDate.length !== 10} onPress={() => void proceed()} />
  </View>;
}
