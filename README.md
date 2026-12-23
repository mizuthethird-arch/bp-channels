# bp-channels

Every way an order or a notice leaves or enters the bar outside its own apps: the delivery channels, WhatsApp conversations, API keys and outgoing webhooks.

## Delivery channels

- `PUT /api/v1/channels/{id}` connects Glovo, Uber Eats or Just Eat with its store and integration key. The key is stored encrypted.
- `POST /api/v1/webhooks/aggregators/{provider}` receives an order. The signature covers the time and the exact body, and a time more than five minutes away is refused. The same order counts once.
- A worker places each order in bp-ordering and tells the platform when it is accepted, rejected, ready or cancelled. After ten failed tries the order is left as `failed` for a person.
- The menu is sent again after a change of the carta, and a sold-out dish is sent within seconds. Dishes that need a choice are skipped and listed.
- One platform that is down never stops the others.

## WhatsApp conversations

bp-notify owns the messages. This service links each conversation to the last order of the same phone. It keeps a hash of the phone and its last two digits, and deletes everything after 30 days.

## Public API and webhooks

- API keys are shown once and stored as a hash. `GET /api/v1/public/orders` allows 60 requests a minute for each key.
- Outgoing webhooks carry no personal data. They are signed with `X-BarPraza-Signature: t=<seconds>,v1=<HMAC-SHA256 of t.body>` and go only to https addresses of the public internet, checked again for every delivery.
- A delivery is tried five times. A webhook is turned off after 20 failures in a row.

The delivery platforms are a mock in Part 1 (`PROVIDER_AGGREGATORS=mock`, WireMock in bp-platform).

## Run the checks

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm format:check && pnpm test:ci
```

The contract is `openapi/channels.yaml` in `@barpraza/contracts`.
