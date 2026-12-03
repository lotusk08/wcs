// Response helpers in Waline's (ThinkJS's) shapes.
export const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_HEADERS = { 'content-type': 'text/plain; charset=utf-8' };

const STATUS_TEXT = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 413: 'Payload Too Large', 500: 'Internal Server Error', 502: 'Bad Gateway' };

/** An error that ends the request with an HTTP status, as Waline's ctx.throw() did: {"errno":403,"errmsg":"Forbidden"}. */
export class HttpError extends Error {
  constructor(status, message = STATUS_TEXT[status] || 'Error') {
    super(message);
    this.status = status;
  }
}

/** A JSON answer that ends the request with HTTP 200, as Waline's success()/fail() did. */
export class Answer {
  constructor(body) {
    this.body = body;
  }
}

export const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': JSON_TYPE, ...headers } });

export const success = (data = '', message = '') => new Answer({ errno: 0, errmsg: message, data });

/** ThinkJS's fail(): fail('text') is errno 1000; fail(401) has an empty message; fail() has no message at all. */
export function fail(errno, errmsg = '', data = '') {
  if (typeof errno !== 'number') [data, errmsg, errno] = [errmsg, errno, 1000];

  const body = { errno, errmsg };

  if (data) body.data = data;

  return new Answer(body);
}

export function text(status, body = '', headers = {}) {
  return new Response(body, { status, headers: { ...TEXT_HEADERS, ...headers } });
}

/** A HEAD answer carries the GET answer's headers and no body. */
export function forMethod(request, response) {
  if (request.method !== 'HEAD' || response.body === null) return response;

  return new Response(null, { status: response.status, headers: response.headers });
}
