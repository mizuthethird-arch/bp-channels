import { consume, createOutbox, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { ChannelsService } from '../application/channels.service.js';
import type { ExternalOrdersService } from '../application/external-orders.service.js';
import type { CreatedOrder, WhatsappService } from '../application/whatsapp.service.js';
import type { WebhooksService } from '../application/webhooks.service.js';
import type { IsEnabled } from '../infrastructure/flags.js';

export interface EventsDeps {
  broker: Broker;
  pool: DbPool;
  whatsapp: WhatsappService;
  orders: ExternalOrdersService;
  channels: ChannelsService;
  webhooks: WebhooksService;
  isEnabled: IsEnabled;
  retryDelaysMs?: number[];
  onError?: (error: unknown) => void;
}

interface EventData extends Omit<CreatedOrder, 'number'> {
  number: number;
  to: string;
  phone: string;
  text: string;
  sent_at: string;
  product_id: string;
  is_available: boolean;
  order_ids: string[];
  request_id: string;
}

/** Follows the orders, the menu and the WhatsApp messages, and queues the outgoing webhooks. */
export function startEventsConsumer(deps: EventsDeps): Promise<Consumer> {
  const { whatsapp, orders, channels, webhooks, isEnabled, ...settings } = deps;
  return consume({
    ...settings,
    queue: 'channels.events',
    bindings: [
      'order.created',
      'order.status_changed',
      'order.cancelled',
      'order.collected',
      'menu.availability',
      'product.updated',
      'whatsapp.message_received',
      'customer.erasure_requested',
    ],
    handler: async (event, tx) => {
      const data = event.data as EventData;
      const setStatus = async (status: string) => {
        await whatsapp.onOrderStatus(tx, data.order_id, status);
        await orders.onStatus(tx, data.order_id, status);
      };
      switch (event.type) {
        case 'order.created':
          await whatsapp.onOrderCreated(tx, {
            order_id: data.order_id,
            number: String(data.number),
            customer_id: data.customer_id ?? null,
            customer_phone: data.customer_phone ?? null,
          });
          break;
        case 'order.status_changed':
          await setStatus(data.to);
          break;
        case 'order.cancelled':
          await setStatus('cancelled');
          break;
        case 'order.collected':
          await setStatus('collected');
          break;
        case 'menu.availability':
          await channels.onAvailability(tx, data.product_id, data.is_available);
          break;
        case 'product.updated':
          await channels.onMenuChanged(tx);
          break;
        case 'whatsapp.message_received':
          await whatsapp.onMessage(tx, data);
          break;
        default:
          await whatsapp.forgetCustomer(tx, data.customer_id, data.order_ids);
          await createOutbox({ producer: 'channels', venueId: event.venue_id }).enqueue(tx, 'erasure.done', {
            request_id: data.request_id,
            service: 'channels',
          });
      }
      if (await isEnabled('channels.public_api')) await webhooks.onEvent(tx, event);
    },
  });
}
