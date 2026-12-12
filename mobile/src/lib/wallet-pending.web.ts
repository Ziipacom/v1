import type { Pending } from "./wallet-pending";
export async function readPending(userId: number): Promise<Pending | null> {
  const raw = sessionStorage.getItem(`ziipa.web3.pending.${userId}`);
  return raw ? JSON.parse(raw) : null;
}
export async function savePending(userId: number, value: Pending | null) {
  const key = `ziipa.web3.pending.${userId}`;
  if (value) sessionStorage.setItem(key, JSON.stringify(value));
  else sessionStorage.removeItem(key);
}

import { parseWalletPreference, type WalletPreference } from "./wallet-types";
export async function readWalletChoice(uid: number) {
  return parseWalletPreference(
    localStorage.getItem("ziipa.wallet.choice." + uid),
  );
}
export async function saveWalletChoice(
  uid: number,
  value: WalletPreference | null,
) {
  const key = "ziipa.wallet.choice." + uid;
  if (!value) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(value));
}
