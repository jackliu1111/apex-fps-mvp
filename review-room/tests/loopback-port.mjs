import {createServer} from 'node:net';
import {once} from 'node:events';

// Use separate ports for concurrent checkouts and other local previews.
export async function loopbackPort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const {port} = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}
