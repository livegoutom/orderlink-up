import type { AdminGraphqlClient } from "./productMatcher.server";

export interface CreateResult {
  orderId: string | null;
  orderName: string | null;
  userErrors: { field: string[] | null; message: string }[];
  // Still "Too many attempts" after the built-in backoff retry - the caller should leave this
  // group pending and slow down, not mark it as failed.
  rateLimited: boolean;
}

export interface ImportPacing {
  batchSize: number;
  delayMs: number;
}

// Shopify caps dev/trial stores at 5 new orders per minute: 1 order per ~13s ≈ 4.6/min stays
// under it. A prior 2-per-13s pacing (~9.2/min) caused live "Too many attempts" failures.
const LIMITED_STORE_PACING: ImportPacing = { batchSize: 1, delayMs: 13000 };
// Paid plans have no documented per-minute order cap, only GraphQL cost limits (handled by
// executeWithThrottleRetry). If Shopify still pushes back, RATE_LIMITED_DELAY_MS slows us down.
const FULL_SPEED_PACING: ImportPacing = { batchSize: 10, delayMs: 1000 };
export const RATE_LIMITED_DELAY_MS = 30000;

// Falls back to the limited pacing whenever the plan can't be read - too slow is safe, too fast
// fails orders.
export async function getImportPacing(admin: { graphql: AdminGraphqlClient }): Promise<ImportPacing> {
  try {
    const response = await admin.graphql(`#graphql
      query ShopPlan {
        shop { plan { partnerDevelopment displayName } }
      }
    `);
    const json = await response.json();
    const plan = json.data?.shop?.plan;
    if (!plan) return LIMITED_STORE_PACING;
    const limited = plan.partnerDevelopment || /trial|development|staff/i.test(plan.displayName ?? "");
    return limited ? LIMITED_STORE_PACING : FULL_SPEED_PACING;
  } catch {
    return LIMITED_STORE_PACING;
  }
}

const DRAFT_ORDER_CREATE_MUTATION = `#graphql
  mutation CreateDraftOrder($input: DraftOrderInput!) {
    draftOrderCreate(input: $input) {
      draftOrder { id name }
      userErrors { field message }
    }
  }
`;

const ORDER_CREATE_MUTATION = `#graphql
  mutation CreateOrder($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) {
      order { id name }
      userErrors { field message }
    }
  }
`;

export async function createDraftOrder(
  admin: { graphql: AdminGraphqlClient },
  draftInput: Record<string, unknown>,
): Promise<CreateResult> {
  let json = await executeWithThrottleRetry(admin, DRAFT_ORDER_CREATE_MUTATION, { input: draftInput });
  let payload = json.data?.draftOrderCreate;

  if (isRateLimited(payload?.userErrors)) {
    await sleep(RATE_LIMIT_BACKOFF_MS);
    json = await executeWithThrottleRetry(admin, DRAFT_ORDER_CREATE_MUTATION, { input: draftInput });
    payload = json.data?.draftOrderCreate;
  }

  return {
    orderId: payload?.draftOrder?.id ?? null,
    orderName: payload?.draftOrder?.name ?? null,
    userErrors: payload?.userErrors ?? topLevelErrorsAsUserErrors(json),
    rateLimited: isRateLimited(payload?.userErrors),
  };
}

export async function createPaidOrder(
  admin: { graphql: AdminGraphqlClient },
  orderInput: Record<string, unknown>,
  options: Record<string, unknown>,
): Promise<CreateResult> {
  let json = await executeWithThrottleRetry(admin, ORDER_CREATE_MUTATION, { order: orderInput, options });
  let payload = json.data?.orderCreate;

  if (isRateLimited(payload?.userErrors)) {
    await sleep(RATE_LIMIT_BACKOFF_MS);
    json = await executeWithThrottleRetry(admin, ORDER_CREATE_MUTATION, { order: orderInput, options });
    payload = json.data?.orderCreate;
  }

  return {
    orderId: payload?.order?.id ?? null,
    orderName: payload?.order?.name ?? null,
    userErrors: payload?.userErrors ?? topLevelErrorsAsUserErrors(json),
    rateLimited: isRateLimited(payload?.userErrors),
  };
}

// "Too many attempts" is a business-level order-creation rate limit, distinct from GraphQL
// cost-based THROTTLED errors - it comes back as a normal userErrors entry, not a top-level
// GraphQL error, and needs a much longer backoff than query-cost throttling.
const RATE_LIMIT_BACKOFF_MS = 20000;

function isRateLimited(userErrors: { message: string }[] | undefined): boolean {
  return Boolean(userErrors?.some((e) => /too many attempts/i.test(e.message)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function getShopCurrency(admin: { graphql: AdminGraphqlClient }): Promise<string> {
  const response = await admin.graphql(`#graphql
    query ShopCurrency {
      shop { currencyCode }
    }
  `);
  const json = await response.json();
  return json.data?.shop?.currencyCode ?? "USD";
}

// The shop's primary location (needs read_locations). Returns null rather than throwing when the
// scope hasn't been approved yet, so imports without Delivered rows keep working.
export async function getPrimaryLocationId(admin: { graphql: AdminGraphqlClient }): Promise<string | null> {
  try {
    const response = await admin.graphql(`#graphql
      query PrimaryLocation {
        location { id }
      }
    `);
    const json = await response.json();
    return json.data?.location?.id ?? null;
  } catch {
    return null;
  }
}

function topLevelErrorsAsUserErrors(json: {
  errors?: { message: string }[];
}): { field: string[] | null; message: string }[] {
  if (!Array.isArray(json.errors) || json.errors.length === 0) return [];
  return json.errors.map((e) => ({ field: null, message: e.message }));
}

async function executeWithThrottleRetry(
  admin: { graphql: AdminGraphqlClient },
  query: string,
  variables: Record<string, unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const response = await admin.graphql(query, { variables });
  const json = await response.json();

  const throttled = Array.isArray(json.errors)
    ? json.errors.some((e: { extensions?: { code?: string } }) => e.extensions?.code === "THROTTLED")
    : false;

  if (throttled) {
    const restoreRate = json.extensions?.cost?.throttleStatus?.restoreRate ?? 50;
    const delayMs = Math.min(2000, Math.max(200, Math.ceil((1 / restoreRate) * 1000)));
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const retryResponse = await admin.graphql(query, { variables });
    return retryResponse.json();
  }

  return json;
}
