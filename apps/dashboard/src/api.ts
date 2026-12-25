export type DashboardStatus = {
  ok: true;
  time: string;
  network: { name: string; caip2: string; explorerBase: string };
  appId: string;
  vaultAddress: string;
  assetId: string;
  owner: string;
  agent: string;
  chainTs: string;
  policy: {
    perTxCap: string;
    perTxCapUsdc: string;
    dailyCap: string;
    dailyCapUsdc: string;
    spentToday: string;
    spentTodayEffective: string;
    spentTodayUsdc: string;
    remainingToday: string;
    remainingTodayUsdc: string;
    dayIndex: string;
    expiryTs: string;
    expiryIso: string;
    expired: boolean;
    paused: boolean;
  };
  vault: {
    usdc: string;
    usdcFormatted: string;
    algo: string;
    algoFormatted: string;
    minAlgo: string;
    minAlgoFormatted: string;
    withdrawableAlgo: string;
    withdrawableAlgoFormatted: string;
  };
  recipients: Array<{ address: string; explorerUrl: string }>;
  recipientsError?: string;
  links: { app: string; vault: string; owner: string; agent: string };
};

export type AgentEvent = {
  time: string;
  url: string;
  amount: string;
  receiver: string | null;
  result: string;
  txId: string | null;
  reason: string | null;
};

export type EventsResponse = {
  ok: true;
  reachable: boolean;
  source: string;
  events: AgentEvent[];
  error?: string;
};

export type BuiltActionTxn = {
  index: number;
  txID: string;
  signer: 'owner' | 'vault';
  role: string;
  unsignedTxnBase64: string;
};

export type BuildActionResponse = {
  ok: true;
  buildId: string;
  action: string;
  summary: string;
  ownerAddress: string;
  txns: BuiltActionTxn[];
  walletIndexes: number[];
};

export type SubmitActionResponse = {
  ok: true;
  success: true;
  action: string;
  summary: string;
  txId: string;
  txIds: string[];
  confirmedRound?: string;
  explorerUrl: string;
};

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new Error(`Network error calling ${url}: ${errorMessage(error)}`);
  }
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${response.status} from ${url}: ${text.slice(0, 200)}`);
    }
  }
  if (!response.ok || (body && typeof body === 'object' && (body as { ok?: boolean }).ok === false)) {
    const message =
      body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `HTTP ${response.status} from ${url}`;
    throw new Error(message);
  }
  return body as T;
}

export function fetchStatus(): Promise<DashboardStatus> {
  return requestJson<DashboardStatus>('/api/status');
}

export function fetchEvents(): Promise<EventsResponse> {
  return requestJson<EventsResponse>('/api/events');
}

export function buildAction(action: Record<string, unknown>): Promise<BuildActionResponse> {
  return requestJson<BuildActionResponse>('/api/actions/build', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action),
  });
}

export function submitAction(
  buildId: string,
  signedTxns: Array<{ index: number; signedTxnBase64: string }>,
): Promise<SubmitActionResponse> {
  return requestJson<SubmitActionResponse>('/api/actions/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ buildId, signedTxns }),
  });
}
