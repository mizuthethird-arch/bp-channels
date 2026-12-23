import { GenericContainer, Wait } from 'testcontainers';

/** WireMock with the same mappings bp-platform serves for this provider. */
export async function startWiremock(provider: string) {
  const container = await new GenericContainer('wiremock/wiremock:3.13.1')
    .withCommand(['--local-response-templating'])
    .withCopyDirectoriesToContainer([{ source: `test/wiremock/${provider}`, target: '/home/wiremock/mappings' }])
    .withExposedPorts(8080)
    .withWaitStrategy(Wait.forHttp('/__admin/health', 8080))
    .start();
  const url = `http://${container.getHost()}:${String(container.getMappedPort(8080))}`;
  return {
    url: `${url}/${provider}`,
    async lastRequest(): Promise<{ body: string; headers: Record<string, string> }> {
      const answer = (await (await fetch(`${url}/__admin/requests?limit=1`)).json()) as {
        requests: { request: { body: string; headers: Record<string, string> } }[];
      };
      return (answer.requests[0] as (typeof answer.requests)[number]).request;
    },
    stop: () => container.stop(),
  };
}

export type Wiremock = Awaited<ReturnType<typeof startWiremock>>;
