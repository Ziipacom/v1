import { useState } from "react";
import {
  ImageBackground,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { LinearGradient } from "expo-linear-gradient";
import { ArrowUpRight, Eye, EyeOff, Play, Sparkles } from "lucide-react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStack } from "../lib/types";
import { color, styles } from "../theme";
import { Action, Field, Logo, Notice } from "../components/ui";
import { useZiipa } from "../provider";
import { demoEnabled, limitedStoreBeta } from "../lib/config";
import { request } from "../lib/api";

const policyLink = { color: color.text, textDecorationLine: "underline" as const };

function PolicyNotice({ open }: { open: (kind: RootStack["Legal"]["kind"]) => void }) {
  return (
    <Text style={[styles.small, { textAlign: "center", fontSize: 12, lineHeight: 18, maxWidth: 360, alignSelf: "center" }]}>
      By continuing, you agree to Ziipa’s{" "}
      <Text accessibilityRole="link" style={policyLink}
        onPress={() => open("terms")}>Terms of Use</Text> and{" "}
      <Text accessibilityRole="link" style={policyLink}
        onPress={() => open("community")}>Community Rules</Text>{" "}
      and acknowledge our{" "}
      <Text accessibilityRole="link" style={policyLink}
        onPress={() => open("privacy")}>Privacy Policy</Text>.
    </Text>
  );
}

export function WelcomeScreen({
  navigation,
}: NativeStackScreenProps<RootStack, "Welcome">) {
  const { enterGuest } = useZiipa();
  const [openError, setOpenError] = useState("");
  return (
    <View style={styles.screen}>
      <ImageBackground
        source={require("../../assets/media/dj.jpg")}
        style={{ flex: 1 }}
        resizeMode="cover"
      >
        <LinearGradient
          colors={["#110D1C22", "#110D1C66", color.bg]}
          style={{ flex: 1 }}
        >
          <SafeAreaView style={{ flex: 1 }}>
            <ScrollView contentContainerStyle={{ flexGrow: 1 }} showsVerticalScrollIndicator={false}>
              <View style={{ padding: 25 }}>
                <Logo width={125} />
              </View>
              <View style={{ flex: 1 }} />
              <View style={{ padding: 26, gap: 22 }}>
                <View style={styles.row}>
                  <Sparkles color={color.lime} size={16} />
                  <Text style={styles.eyebrow}>
                    ONE WORLD. ENDLESS POSSIBILITIES.
                  </Text>
                </View>
                <Text style={[styles.title, { fontSize: 48, lineHeight: 50 }]}>
                  A world{"\n"}of <Text style={{ color: "#BA92FF" }}>yours.</Text>
                </Text>
                <Text style={styles.body}>
                  Find your people. Share your creativity. Explore video, music,
                  and your next obsession.
                </Text>
                <Action
                  title="Sign in"
                  icon={ArrowUpRight}
                  onPress={() => navigation.navigate("Login", { register: false })}
                />
                <Action
                  secondary
                  title="Register"
                  onPress={() => {
                    if (!limitedStoreBeta) {
                      navigation.navigate("Login", { register: true });
                      return;
                    }
                    // Legacy sign-in-only beta builds have no native registration API.
                    setOpenError("");
                    void Linking.openURL("https://ziipa.com/portal?mode=register")
                      .catch(() => setOpenError("Couldn’t open registration. Please try again."));
                  }}
                />
                {!!openError && <Notice text={openError} error />}
                {demoEnabled && (
                  <Pressable
                    accessibilityRole="button"
                    onPress={enterGuest}
                    style={[
                      styles.row,
                      { justifyContent: "center", minHeight: 44 },
                    ]}
                  >
                    <Play size={15} color={color.muted} />
                    <Text style={styles.small}>Explore the sample app</Text>
                  </Pressable>
                )}
                <PolicyNotice open={(kind) => navigation.navigate("Legal", { kind })} />
              </View>
            </ScrollView>
          </SafeAreaView>
        </LinearGradient>
      </ImageBackground>
    </View>
  );
}
export function LoginScreen({
  route,
  navigation,
}: NativeStackScreenProps<RootStack, "Login">) {
  const [register, setRegister] = useState(!limitedStoreBeta && (route.params?.register ?? false));
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const { authenticate } = useZiipa();
  async function submit() {
    if (busy) return;
    if (
      !email.trim() ||
      !password ||
      (register && (!name.trim() || password.length < 12))
    ) {
      setError(
        "Enter your details. New passwords need at least 12 characters.",
      );
      return;
    }
    setShowPassword(false);
    setBusy(true);
    setError("");
    try {
      setStatus("");
      const outcome = await authenticate(email, password, register ? { name } : undefined);
      if (outcome) {
        setRegister(false);
        setPassword("");
        setStatus(outcome.verificationMessage);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.page}
      >
        <Logo width={137} />
        <Text style={styles.title}>{register ? "Create account" : "Welcome back"}</Text>
        {!!status && <Text accessibilityLiveRegion="polite" style={styles.small}>{status}</Text>}
        {register && (
          <Field
            label="Your name"
            value={name}
            onChangeText={setName}
            maxLength={100}
            autoComplete="name"
            editable={!busy}
          />
        )}
        <Field
          label="Email address"
          value={email}
          onChangeText={setEmail}
          keyboardType="email-address"
          autoCapitalize="none"
          autoComplete="email"
          textContentType="emailAddress"
          maxLength={320}
          editable={!busy}
        />
        <View>
          <Field
            label={register ? "Password · at least 12 characters" : "Password"}
            value={password}
            onChangeText={setPassword}
            secureTextEntry={!showPassword}
            textContentType={register ? "newPassword" : "password"}
            autoComplete={register ? "new-password" : "current-password"}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            maxLength={128}
            editable={!busy}
            style={{ minHeight: 48, paddingEnd: 52 }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showPassword ? "Hide password" : "Show password"}
            disabled={busy}
            onPress={() => setShowPassword((visible) => !visible)}
            style={{ position: "absolute", end: 2, bottom: 0, height: 48, width: 46, alignItems: "center", justifyContent: "center" }}
          >
            {showPassword ? <EyeOff size={20} color={color.text} /> : <Eye size={20} color={color.text} />}
          </Pressable>
        </View>
        {!!error && <Notice text={error} error />}
        <Action
          testID="auth-submit"
          title={register ? "Create account" : "Sign in"}
          onPress={() => void submit()}
          busy={busy}
        />
        <PolicyNotice open={(kind) => navigation.navigate("Legal", { kind })} />
        {!register && (
          <Action
            secondary
            title="Email me a password reset link"
            disabled={busy || !email.trim()}
            onPress={() => {
              setBusy(true);
              setError("");
              void request<{ message: string }>("/api/auth/forgot-password", undefined, { email: email.trim() })
                .then((result) => setError(result.message))
                .catch((e) => setError((e as Error).message))
                .finally(() => setBusy(false));
            }}
          />
        )}
        {!limitedStoreBeta && <Action
          secondary
          title={
            register
              ? "Already a member? Sign in"
              : "New to Ziipa? Create an account"
          }
          onPress={() => {
            setStatus("");
            setPassword("");
            setRegister(!register);
            setShowPassword(false);
            setError("");
          }}
          disabled={busy}
        />}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
