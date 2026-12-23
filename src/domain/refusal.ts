/** A rule of the business that stops a request. The routes answer its status and code. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const notFound = () => new Refusal(404, 'not_found', 'Not found');
