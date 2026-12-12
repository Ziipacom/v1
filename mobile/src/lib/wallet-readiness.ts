import type { Intent, WalletConfig } from "./wallet-types";

// Public Reown application identity, not a signing key or secret. The same
// default keeps portal exports and native beta builds on Ziipa's project.
export const publicWalletConnectProjectId = "9c65a916dd054ea5033d0cc926ddab8e";

/** Shared by beta and web: there is deliberately no mainnet switch. */
export function assertWalletNetwork(
  chainId: number,
  development: boolean,
  platform: string,
) {
  if (chainId === 84532 || chainId === 11155111) return;
  if (chainId === 31337 && development && platform === "web") return;
  throw new Error("Select Base Sepolia or Ethereum Sepolia.");
}

export function mintSetupIssue(
  config: WalletConfig | null,
  chainId: number,
  kind: "mint_nft" | "create_token",
) {
  if (!config) return "Checking minting availability…";
  if (config.testnet_only !== true) return "Minting is unavailable.";
  const chain = config.chains.find((row) => row.id === chainId);
  const contract = kind === "mint_nft" ? "collectibles" : "factory";
  const address = chain?.contracts?.[contract] || "";
  if (
    !chain ||
    !/^0x[0-9a-fA-F]{40}$/.test(address) ||
    /^0x0{40}$/i.test(address)
  )
    return "Minting is unavailable on this network. Try another network.";
  if (
    chainId !== 31337 &&
    config.storage !== "public_ipfs" &&
    config.storage !== "pinata_ipfs"
  )
    return "Minting is unavailable without public media storage.";
  return "";
}

// Only for a new connection. Never request a wallet switch from config alone.
export function initialMintNetwork(
  config: WalletConfig,
  kind: "mint_nft" | "create_token",
) {
  return (
    [84532, 11155111].find((id) => !mintSetupIssue(config, id, kind)) ?? 84532
  );
}

/** Check the actual transaction network before an external wallet can sign it. */
export function assertWalletIntent(
  intent: Intent,
  development: boolean,
  platform: string,
) {
  assertWalletNetwork(intent.chain_id, development, platform);
  if (Number(intent.transaction.chainId) !== intent.chain_id)
    throw new Error(
      "The transaction network does not match your wallet’s selected network.",
    );

  if (intent.summary?.service_fee_units !== undefined) checkFeeReview(intent);
}

function checkFeeReview(intent: Intent) {
  const { kind, chain_id, transaction: tx, summary: q } = intent;
  const fail = (): never => {
    throw new Error("Wallet payment does not match the fee review.");
  };
  if (![31337, 11155111].includes(chain_id)) fail();
  function address(v: unknown) {
    if (
      typeof v !== "string" ||
      !/^0x[0-9a-f]{40}$/i.test(v) ||
      /^0x0{40}$/i.test(v)
    )
      return fail();
    return v.toLowerCase();
  }
  function units(v: unknown) {
    if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(v))
      return fail();
    return BigInt(v);
  }
  const fee = units(q.service_fee_units),
    rate = units(q.service_fee_rate),
    principal = units(q.principal_units);
  const total = units(q.total_units),
    target = address(q.review_contract),
    data = tx.data.toLowerCase();
  if (
    address(q.sender) !== address(tx.from) ||
    address(q.service_fee_recipient) === target ||
    total !== principal + fee ||
    !/^0x[0-9a-f]+$/i.test(tx.value)
  )
    fail();
  const reward = kind === "reward_deposit" || kind === "reward_approve";
  const fixed = kind === "mint_nft" || kind === "create_token";
  const amount = BigInt(tx.value);
  if (rate !== (fixed ? BigInt("10000000000000") : BigInt(100))) fail();
  if (
    fixed
      ? principal !== BigInt(0) || fee !== rate
      : principal <= BigInt(0) || fee !== (principal * rate) / BigInt(10000)
  )
    fail();
  const word = (i: number) => data.slice(10 + i * 64, 74 + i * 64);
  const wordAddress = (v: unknown) => address(v).slice(2).padStart(64, "0");
  if (reward) {
    const token = address(q.token_address);
    if (
      amount !== BigInt(0) ||
      address(q.service_fee_asset) !== token ||
      address(q.pool_contract) !== target ||
      data.length !== 138 ||
      units(q.amount_units) !== principal
    )
      fail();
    if (kind === "reward_approve") {
      if (
        address(tx.to) !== token ||
        !data.startsWith("0x095ea7b3") ||
        word(0) !== wordAddress(target) ||
        BigInt("0x" + word(1)) !== total
      )
        fail();
    } else if (
      address(tx.to) !== target ||
      !data.startsWith("0x47e7ef24") ||
      word(0) !== wordAddress(token) ||
      BigInt("0x" + word(1)) !== principal
    )
      fail();
    return;
  }
  if (
    !/^0x0{40}$/i.test(String(q.service_fee_asset)) ||
    address(tx.to) !== target ||
    amount !== total
  )
    fail();
  if (kind === "tip") {
    const bps = units(String(q.curator_bps));
    if (
      data.length !== 266 ||
      !data.startsWith("0x0443c853") ||
      word(0) !== wordAddress(q.recipient) ||
      word(1) !==
        (bps === BigInt(0) ? "0".repeat(64) : wordAddress(q.curator)) ||
      BigInt("0x" + word(2)) !== bps ||
      bps > BigInt(5000) ||
      BigInt("0x" + word(3)) !== principal
    )
      fail();
  } else if (
    !fixed ||
    !data.startsWith(kind === "mint_nft" ? "0xcbbb20a4" : "0x322caed1")
  )
    fail();
}
