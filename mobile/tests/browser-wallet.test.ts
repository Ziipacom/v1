import test from "node:test";
import assert from "node:assert/strict";
import { browserSession, discoverWallets } from "../src/lib/wallet-injected.web.ts";

const connect = { method: "eth_requestAccounts" };
const send = { method: "eth_sendTransaction" };
const provider = (value: string) => ({ request: async () => value });

test("multiple extensions stay separate despite the default injector", async () => {
  const host = Object.assign(new EventTarget(), { ethereum: provider("wrong") });
  const find = discoverWallets(host as unknown as Window);
  const announce = (name: string, id: number, wallet: ReturnType<typeof find>[number]["provider"] = provider(name)) =>
    host.dispatchEvent(new CustomEvent("eip6963:announceProvider", {
      detail: { provider: wallet, info: {
        uuid: "6508c64f-7355-4e48-a797-843e8d40300" + id, rdns: "io.example", name,
      } },
    }));
  assert.equal(find()[0].provider, host.ethereum);
  announce("One", 1);
  announce("Two", 2);
  announce("Spoof", 2);
  announce("Two again", 3, find()[1].provider);
  announce("Bad" + String.fromCharCode(0x202e), 4);
  assert.deepEqual(find().map(c => c.name), ["One", "Two"]);
  let calls = 0;
  const session = browserSession(find(), async items => { calls++; return items[1].provider; });
  await assert.rejects(session.request(send), /Connect/);
  assert.equal(await session.request(connect), "Two");
  announce("Late", 5);
  assert.equal(await session.request({ method: "personal_sign" }), "Two");
  assert.equal(await session.request(send), "Two");
  assert.equal(calls, 1);
});

test("a stuck provider expires without resuming a late wallet response", async () => {
  let finish!: (value: string) => void;
  const delayed = new Promise<string>(resolve => { finish = resolve; });
  const session = browserSession([{ name: "One", domain: "", provider: { request: () => delayed } }], undefined, 10);
  await assert.rejects(session.request(connect), /timed out/);
  finish("late");
  await assert.rejects(session.request(send), /Reconnect/);
});

test("a pending transaction is never timed out or replayed by discovery", async () => {
  let count = 0;
  const session = browserSession([{ name: "One", domain: "", provider: {
    request: async args => {
      if (args.method === send.method) {
        count++;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return "ok";
    },
  } }], undefined, 10);
  await session.request(connect);
  assert.equal(await session.request(send), "ok");
  assert.equal(count, 1);
});
