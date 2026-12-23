const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

// Loaded on first use: only visitors with a classic Stellar wallet need it.
const extension = () => import("@stellar/freighter-api");

/** The extension reports refusals as `{ code, message }` next to an empty result. */
function check<T extends { error?: { message?: string } }>(r: T): T {
  if (r.error) throw new Error(r.error.message ?? "The wallet refused the request.");
  return r;
}

/** Whether the Freighter extension (now also published as Varial) answers in this browser. */
export async function hasStellarWallet(): Promise<boolean> {
  try {
    return (await (await extension()).isConnected()).isConnected;
  } catch {
    return false;
  }
}

/** Asks the wallet for its account; the payer approves this once per site. */
export async function connectStellarWallet(): Promise<string> {
  const { requestAccess, getNetworkDetails } = await extension();
  if (!(await hasStellarWallet())) throw new Error("The Freighter extension does not answer in this browser. Open this page where it is installed and unlocked.");
  const { address } = check(await requestAccess());
  if (!address) throw new Error("The wallet did not share an account.");
  const { networkPassphrase } = check(await getNetworkDetails());
  if (networkPassphrase !== TESTNET_PASSPHRASE) throw new Error("The wallet is on another network. Switch it to Testnet and try again.");
  return address;
}

/** Signs one Soroban authorization (a base64 `HashIdPreimage`) as `address`; returns the base64 signature. */
export async function signWithStellarWallet(authPreimageXdr: string, address: string): Promise<string> {
  const connected = await connectStellarWallet();
  if (connected !== address) throw new Error(`The wallet is on account ${connected.slice(0, 6)}...${connected.slice(-4)}. Select ${address.slice(0, 6)}...${address.slice(-4)} in it and try again.`);
  const { signAuthEntry } = await extension();
  const { signedAuthEntry } = check(await signAuthEntry(authPreimageXdr, { address, networkPassphrase: TESTNET_PASSPHRASE }));
  if (!signedAuthEntry) throw new Error("The wallet returned no signature.");
  return signedAuthEntry;
}
