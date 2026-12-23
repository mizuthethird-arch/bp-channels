const TIMEOUT_MS = 5000;

/** Another service of the platform did not answer. */
export class ServiceUnavailable extends Error {}

export interface InternalApiOptions {
  baseUrl: string;
  getServiceToken: (scope: string) => Promise<string>;
}

/** Calls one service of the platform with a service token. Network failures and statuses of 500 or more are ServiceUnavailable. */
export function createInternalApi({ baseUrl, getServiceToken }: InternalApiOptions) {
  return async (scope: string, path: string, write?: { body: unknown; idempotencyKey: string }): Promise<Response> => {
    try {
      const token = await getServiceToken(scope);
      const response = await fetch(baseUrl + path, {
        ...(write ? { method: 'POST', body: JSON.stringify(write.body) } : {}),
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(write ? { 'idempotency-key': write.idempotencyKey } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status >= 500) throw new Error(`answered ${String(response.status)}`);
      return response;
    } catch (error) {
      throw new ServiceUnavailable(`${path} cannot be reached`, { cause: error });
    }
  };
}

export type InternalApi = ReturnType<typeof createInternalApi>;

/** The JSON of an answer that must be a success. */
export async function okJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new ServiceUnavailable(`unexpected status ${String(response.status)}`);
  return response.json();
}
