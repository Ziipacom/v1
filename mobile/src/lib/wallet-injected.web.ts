import type { EVMProvider } from "./wallet-types";

type Choice = { name: string; domain: string; provider: EVMProvider };
type Host = Window & { ethereum?: EVMProvider };

// Announcements describe untrusted extensions. Never render their markup,
// load their icons or use a claimed domain to authorize a signer.
export function discoverWallets(host: Host) {
  const choices = new Map<string, Choice>();
  const providers = new Set<EVMProvider>();
  function announce(event: Event) {
    try {
      const { info, provider } = (event as CustomEvent).detail ?? {};
      const { uuid, name, rdns } = info ?? {};
      if (
        choices.size >= 32 || typeof uuid !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid) ||
        typeof name !== "string" || !name.trim() || name.length > 80 ||
        /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(name) ||
        typeof rdns !== "string" || rdns.length > 160 ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(rdns) ||
        typeof provider?.request !== "function" ||
        providers.has(provider) || choices.has(uuid.toLowerCase())
      ) return;
      choices.set(uuid.toLowerCase(), { name: name.trim(), domain: rdns, provider });
      providers.add(provider);
    } catch { /* A malformed extension must not block the other wallets. */ }
  }
  host.addEventListener("eip6963:announceProvider", announce);
  host.dispatchEvent(new Event("eip6963:requestProvider"));
  return () => {
    if (choices.size) return Array.from(choices.values());
    try {
      const legacy = host.ethereum;
      if (typeof legacy?.request === "function")
        return [{ name: "Browser wallet", domain: "", provider: legacy }];
    } catch { /* Browser policy can restrict access to extensions. */ }
    return [];
  };
}

function choose(choices: Choice[]) {
  return new Promise<EVMProvider>((resolve, reject) => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", "Choose a wallet");
    dialog.style.cssText = "width:min(360px,86vw);max-height:78vh;overflow:auto;border:1px solid #43384f;border-radius:20px;background:#130e20;color:#faf7ff;padding:20px;box-shadow:0 12px 80px #0009;font:600 19px system-ui";
    const heading = document.createElement("div");
    heading.textContent = "Choose a wallet";
    dialog.append(heading);
    const finish = (provider?: EVMProvider) => {
      dialog.close();
      dialog.remove();
      if (provider) resolve(provider);
      else reject(Object.assign(new Error("Wallet selection cancelled."), { code: 4001 }));
    };
    const button = (name: string, domain?: string, provider?: EVMProvider) => {
      const el = document.createElement("button");
      el.type = "button";
      el.style.cssText = "display:block;width:100%;background:#272034;color:inherit;cursor:pointer;text-align:left;padding:14px;border:1px solid #43384f;border-radius:12px;margin:12px 0 0;font:600 16px system-ui;overflow-wrap:anywhere";
      el.textContent = name;
      if (domain) {
        const origin = document.createElement("small");
        origin.textContent = domain;
        origin.style.cssText = "display:block;color:#c9bed8;font-weight:400;margin-top:3px";
        el.append(origin);
      }
      el.onclick = () => finish(provider);
      dialog.append(el);
    };
    choices.forEach(({ name, domain, provider }) => button(name, domain, provider));
    button("Cancel");
    dialog.oncancel = (event) => { event.preventDefault(); finish(); };
    document.body.append(dialog);
    try { dialog.showModal(); } catch (error) { dialog.remove(); reject(error); }
  });
}

// A connection owns one provider. Never switch providers on a late announcement,
// retry a signature or time out a submitted transaction that may still settle.
export function browserSession(
  choices: Choice[], select = choose, timeoutMs = 60000,
): EVMProvider {
  let current: EVMProvider | undefined;
  let pending: Promise<EVMProvider> | undefined;
  let expired = false;
  return {
    async request(args) {
      if (expired) throw new Error("Reconnect your browser wallet.");
      if (!current) {
        if (args.method !== "eth_requestAccounts" || !choices.length)
          throw new Error("Connect your wallet first.");
        current = choices.length === 1 ? choices[0].provider : await (pending ??= select(choices));
      }
      if (args.method === "eth_sendTransaction") return current.request(args);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          current.request(args),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              expired = true;
              reject(new Error("Browser wallet timed out."));
            }, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    on: (event, listener) => current?.on?.(event, listener),
    removeListener: (event, listener) => current?.removeListener?.(event, listener),
  };
}

const local = typeof window === "undefined" ? undefined : discoverWallets(window);
let parentWallets: ReturnType<typeof discoverWallets> | undefined;
try {
  if (typeof window !== "undefined" && window.parent !== window &&
      window.parent.location.origin === window.location.origin)
    parentWallets = discoverWallets(window.parent);
} catch { /* Never access a cross-origin frame. */ }

export function injectedWallet(): EVMProvider | undefined {
  const here = local?.() ?? [];
  const parent = parentWallets?.() ?? [];
  const choices = here.some(c => c.domain) || !parent.length ? here : parent;
  return choices.length ? browserSession(choices) : undefined;
}
