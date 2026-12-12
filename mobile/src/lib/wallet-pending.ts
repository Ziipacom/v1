import * as SecureStore from "expo-secure-store";
import type { RewardDraft } from "./rewards-types";
export type Pending = {
  intentId: string;
  hash: string;
  settlement?: boolean;
  rewardProgramDraft?: RewardDraft;
};
export async function readPending(userId: number): Promise<Pending | null> {
  const raw = await SecureStore.getItemAsync(`ziipa.web3.pending.${userId}`);
  return raw ? JSON.parse(raw) : null;
}
export async function savePending(userId: number, value: Pending | null) {
  const key = `ziipa.web3.pending.${userId}`;
  if (value)
    await SecureStore.setItemAsync(key, JSON.stringify(value), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  else await SecureStore.deleteItemAsync(key);
}

import { parseWalletPreference, type WalletPreference } from "./wallet-types";
export async function readWalletChoice(uid: number) {
  return parseWalletPreference(
    await SecureStore.getItemAsync("ziipa.wallet.choice." + uid),
  );
}
export async function saveWalletChoice(
  uid: number,
  value: WalletPreference | null,
) {
  const key = "ziipa.wallet.choice." + uid;
  if (!value) return SecureStore.deleteItemAsync(key);
  await SecureStore.setItemAsync(key, JSON.stringify(value), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}
