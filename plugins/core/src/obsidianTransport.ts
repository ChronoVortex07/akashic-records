import { requestUrl } from 'obsidian';
import { NetworkError, describeError, lowerCaseKeys, type HttpTransport } from './client/transport';

/**
 * HttpTransport over Obsidian's requestUrl: available on desktop and mobile and not subject
 * to CORS, so the service needs no CORS headers. It has no abort/timeout parameter; the
 * ConnectionService bounds the wait instead.
 */
export const obsidianTransport: HttpTransport = async (request) => {
  const { 'Content-Type': contentType, ...headers } = request.headers;
  let response;
  try {
    response = await requestUrl({
      url: request.url,
      method: request.method,
      headers,
      body: request.body,
      contentType,
      throw: false,
    });
  } catch (err) {
    // No HTTP response at all. Never include request details (they carry the token).
    throw new NetworkError(describeError(err));
  }
  if (request.responseType === 'bytes') {
    return {
      status: response.status,
      headers: lowerCaseKeys(response.headers),
      text: '',
      bytes: response.arrayBuffer,
    };
  }
  let text = '';
  try {
    text = response.text;
  } catch {
    text = '';
  }
  return { status: response.status, headers: lowerCaseKeys(response.headers), text };
};
