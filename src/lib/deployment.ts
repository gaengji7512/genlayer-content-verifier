import type { NetworkKey } from "@/lib/networks";

/**
 * Public ContentVerifier used by the hosted app.
 *
 * Studionet is the default because a first-time visitor can create a throwaway
 * signer and receive simulator GEN from the Studio RPC with no wallet, faucet
 * form, or purchase. Bradbury remains available as an advanced override, but
 * its public faucet currently requires GitHub + captcha and is not realistic
 * for zero-setup use. Studionet state is temporary; this address is the one
 * reviewers should use while it remains live on the Studio RPC and explorer.
 */
export const PUBLIC_DEPLOYMENT = {
  network: "studionet" as const satisfies NetworkKey,
  networkLabel: "GenLayer Studio",
  contractAddress: "0x5AfE10e67b8A20Dff65c62dc365a8cf3Bd9b5DeE",
  deployTx: "0x2ae6def8d8cbe56d7735ce17ddee4388716996d87a373f2825cd280fddcce2e7",
  deployer: "0x7c4Ed49b811D46E20cF59F7E36043A399f75C47a",
} as const;

export const DEFAULT_NETWORK: NetworkKey = PUBLIC_DEPLOYMENT.network;

export function defaultContractAddress(network: NetworkKey): string {
  return network === PUBLIC_DEPLOYMENT.network ? PUBLIC_DEPLOYMENT.contractAddress : "";
}

export function isPublicContract(network: NetworkKey, address: string): boolean {
  return (
    network === PUBLIC_DEPLOYMENT.network &&
    address.toLowerCase() === PUBLIC_DEPLOYMENT.contractAddress.toLowerCase()
  );
}
