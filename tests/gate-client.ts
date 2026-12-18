import { request } from 'node:http';

/** One POST to a plugin control socket, as the bridge sends it. */
export function gatePost(socketPath: string, route: string, body: unknown, token?: string, signal?: AbortSignal): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/' + route, method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, signal }, response => {
      let raw = ''; response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

/** A fetch-shaped call to a control socket route, for tests written against an HTTP endpoint. */
export async function gateFetch(socketPath: string, route: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) {
  const { status, raw } = await new Promise<{ status: number; raw: string }>((resolve, reject) => {
    const req = request({ socketPath, path: route.startsWith('/') ? route : '/' + route, method: init.method ?? 'GET', headers: init.headers, signal: init.signal }, response => {
      let raw = ''; response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, raw }));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end(init.body);
  });
  return { status, ok: status >= 200 && status < 300, json: async () => JSON.parse(raw) };
}
