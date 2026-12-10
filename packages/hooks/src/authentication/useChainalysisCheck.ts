import { useQuery } from '@tanstack/react-query';
import { useReadContract } from 'wagmi';
import { chainalysisOracleAbi, chainalysisOracleAddress, DEFAULT_ORACLE_CHAIN_ID } from './chainalysisOracle';

type AuthResponse = {
  addressAllowed: boolean;
};

type UseChainalysisCheckProps = {
  address?: string;
  chainId?: number;
  enabled?: boolean;
  /**
   * Optional https:// sanctions screening API base URL (e.g. https://eaglevirtual.com).
   * Chainalysis stopped updating its public sanctions oracle contracts in March 2026;
   * when set, screens via GET {base}/v1/check/{address}?only=sanctions (keyless CORS)
   * instead of reading the legacy contract.
   */
  sanctionsApiUrl?: string;
};

function normalizeHttpsBaseUrl(rawUrl: string): { origin: string; basePath: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('sanctionsApiUrl must be a valid https:// URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('sanctionsApiUrl must use an https:// origin without credentials');
  }
  return { origin: parsed.origin, basePath: parsed.pathname.replace(/\/+$/, '') };
}

async function checkAddressViaSanctionsApi(
  address: string,
  sanctionsApiUrl: string
): Promise<AuthResponse> {
  const { origin, basePath } = normalizeHttpsBaseUrl(sanctionsApiUrl);
  const endpoint = new URL(origin);
  endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(address)}`;
  endpoint.searchParams.set('only', 'sanctions');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(endpoint.toString(), {
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`Sanctions API returned HTTP ${res.status}`);
    }
    const payload = (await res.json()) as {
      sanctions?: { complete?: unknown; status?: unknown };
    };
    if (payload?.sanctions?.complete !== true) {
      throw new Error('Sanctions API response was incomplete');
    }
    if (payload.sanctions.status === 'SANCTIONED') {
      return { addressAllowed: false };
    }
    if (payload.sanctions.status === 'NONE' || payload.sanctions.status === 'UNSANCTIONED') {
      return { addressAllowed: true };
    }
    throw new Error('Sanctions API returned an unrecognized status');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Hook to check if an address is sanctioned. Defaults to the legacy Chainalysis Oracle
 * contract (stopped updating March 2026) and supports an opt-in HTTPS sanctions API via
 * `sanctionsApiUrl`.
 *
 * @returns normalized response where `addressAllowed: true` means the address is NOT sanctioned
 */
export const useChainalysisCheck = ({
  address,
  chainId,
  enabled = true,
  sanctionsApiUrl
}: UseChainalysisCheckProps): {
  data: AuthResponse | undefined;
  error: Error | undefined;
  isLoading: boolean;
} => {
  const trimmedApiUrl = sanctionsApiUrl?.trim() || undefined;
  // Use the chain's oracle if available, otherwise fall back to mainnet
  const effectiveChainId = chainId && chainalysisOracleAddress[chainId] ? chainId : DEFAULT_ORACLE_CHAIN_ID;
  const oracleAddress = chainalysisOracleAddress[effectiveChainId];

  const { data, error, isLoading } = useReadContract({
    address: oracleAddress,
    abi: chainalysisOracleAbi,
    functionName: 'isSanctioned',
    args: address ? [address as `0x${string}`] : undefined,
    chainId: effectiveChainId,
    query: {
      enabled: enabled && !!address && !trimmedApiUrl
    }
  });

  const apiQuery = useQuery<AuthResponse, Error>({
    queryKey: ['useChainalysisCheck:api', trimmedApiUrl, address],
    queryFn: () => checkAddressViaSanctionsApi(address!, trimmedApiUrl!),
    enabled: enabled && !!address && !!trimmedApiUrl,
    staleTime: 60_000
  });

  if (trimmedApiUrl) {
    return {
      data: apiQuery.data,
      error: apiQuery.error ?? undefined,
      isLoading: apiQuery.isLoading
    };
  }

  // Normalize: isSanctioned = true means address is NOT allowed
  // So addressAllowed = !isSanctioned
  const normalizedData = data !== undefined ? { addressAllowed: !data } : undefined;

  return {
    data: normalizedData,
    error: error ?? undefined,
    isLoading
  };
};
