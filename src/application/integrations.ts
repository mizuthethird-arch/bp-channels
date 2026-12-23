import type { IsEnabled } from '../infrastructure/flags.js';
import type { ChannelsService } from './channels.service.js';
import type { WebhooksService } from './webhooks.service.js';

const STATUS_OF_CHANNEL = { connected: 'connected', error: 'error', disconnected: 'disabled' } as const;

/** The state of every outside connection, for the integrations screen. All of them are mocks in Part 1. */
export async function listIntegrations(deps: {
  channels: Pick<ChannelsService, 'list'>;
  webhooks: Pick<WebhooksService, 'list'>;
  isEnabled: IsEnabled;
}) {
  const [channels, webhooks, hasDelivery, hasWhatsapp, hasSms, hasApi] = await Promise.all([
    deps.channels.list(),
    deps.webhooks.list(),
    deps.isEnabled('channels.delivery'),
    deps.isEnabled('channels.whatsapp'),
    deps.isEnabled('channels.sms'),
    deps.isEnabled('channels.public_api'),
  ]);
  const inUse = webhooks.filter((webhook) => webhook.status !== 'paused');
  const failing = inUse.filter((webhook) => webhook.status !== 'active').length;
  const mode = 'mock';
  return [
    ...channels.map((channel) => ({
      id: channel.id,
      status: hasDelivery ? STATUS_OF_CHANNEL[channel.status] : 'disabled',
      mode,
      detail: channel.last_error,
    })),
    { id: 'whatsapp', status: hasWhatsapp ? 'connected' : 'disabled', mode, detail: null },
    { id: 'sms', status: hasSms ? 'connected' : 'disabled', mode, detail: null },
    {
      id: 'webhooks',
      status: !hasApi || inUse.length === 0 ? 'disabled' : failing > 0 ? 'error' : 'connected',
      mode,
      detail: failing > 0 ? `${String(failing)} webhooks fail` : null,
    },
  ];
}
