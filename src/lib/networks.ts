export type NetworkKey = "studionet" | "testnetBradbury";

export type NetworkInfo = {
  key: NetworkKey;
  label: string;
  shortLabel: string;
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  isStudio: boolean;
  description: string;
  /** Native currency note shown under the network selector. */
  feeNote: string;
  faucetUrl?: string;
};

export const NETWORKS: Record<NetworkKey, NetworkInfo> = {
  studionet: {
    key: "studionet",
    label: "GenLayer Studio",
    shortLabel: "Studio",
    chainId: 61999,
    rpcUrl: "https://studio.genlayer.com/api",
    explorerUrl: "https://explorer-studio.genlayer.com",
    isStudio: true,
    description:
      "Public demo network. Throwaway signers are funded automatically — no wallet or purchase.",
    feeNote: "Simulator GEN is credited automatically for the in-browser signer.",
    faucetUrl: "https://studio.genlayer.com",
  },
  testnetBradbury: {
    key: "testnetBradbury",
    label: "Bradbury Testnet",
    shortLabel: "Bradbury",
    chainId: 4221,
    rpcUrl: "https://rpc.bradbury.genlayer.com",
    explorerUrl: "https://scan.bradbury.genlayer.com",
    isStudio: false,
    description:
      "Public GenLayer testnet. Transactions are signed, priced, and finalized by real validators.",
    feeNote: "Writes pay fees in testnet GEN — use the faucet for a fresh signer.",
    faucetUrl: "https://testnet-faucet.genlayer.foundation",
  },
};

export const NETWORK_LIST: NetworkInfo[] = [
  NETWORKS.studionet,
  NETWORKS.testnetBradbury,
];

export function isNetworkKey(value: unknown): value is NetworkKey {
  return value === "studionet" || value === "testnetBradbury";
}

export function networkInfo(key: NetworkKey): NetworkInfo {
  return NETWORKS[key];
}

export function explorerTxUrl(key: NetworkKey, hash: string): string {
  return `${NETWORKS[key].explorerUrl}/tx/${hash}`;
}

export function explorerAddressUrl(key: NetworkKey, address: string): string {
  return `${NETWORKS[key].explorerUrl}/address/${address}`;
}

export const STUDIO_URL = "https://studio.genlayer.com";
export const DOCS_URL = "https://docs.genlayer.com";
export const REPO_URL = "https://github.com/gaengji7512/genlayer-content-verifier";
