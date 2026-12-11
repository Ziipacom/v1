import { useEffect, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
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
      setBirthDate("");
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
      placeholder="YYYY-MM-DD"
      value={birthDate}
      maxLength={10}
      autoCapitalize="none"
      autoCorrect={false}
      editable={!busy}
      onChangeText={setBirthDate}
    />
    <View style={styles.between}>
      <Text style={[styles.small, { flex: 1 }]}>
        I accept the terms and community rules and have read the privacy information.
      </Text>
      <Switch
        accessibilityLabel="Accept terms and community rules"
        value={accepted}
        onValueChange={setAccepted}
        trackColor={{ true: color.purple }}
        disabled={busy}
      />
    </View>
    <View style={[styles.row, { flexWrap: "wrap" }]}>
      {([["terms", "Terms"], ["privacy", "Privacy"], ["community", "Community rules"]] as const).map(
        ([policy, label]) => <Pressable
          key={policy}
          accessibilityRole="link"
          onPress={() => onPolicy(policy)}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={{ color: "#BB94FF" }}>{label}</Text>
        </Pressable>,
      )}
    </View>
    {!!error && <Notice text={error} error />}
    <Action title={actionTitle} busy={busy} onPress={() => void proceed()} />
  </View>;
}
