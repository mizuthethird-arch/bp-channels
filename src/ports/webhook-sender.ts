export interface WebhookSender {
  /** False for anything but https on port 443 of a public address. */
  isAllowed(url: string): Promise<boolean>;
  /** The HTTP status of the answer. Rejects when the address is not allowed or does not answer in time. */
  post(url: string, headers: Record<string, string>, body: string): Promise<number>;
}
