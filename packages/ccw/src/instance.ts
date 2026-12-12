import { createHash } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';

import { errorCode } from './machine.js';

const HOST = '127.0.0.1';
const DYNAMIC_PORT_MIN = 49_152;
const DYNAMIC_PORT_COUNT = 16_384;
const PORT_HASH_HEX_LENGTH = 8;
const OWNER_PROBE_TIMEOUT_MS = 500;

/** 获取当前用户的单实例锁 */
export async function acquireInstance(): Promise<{ release(): Promise<void> }> {
  // 按系统用户确定实例身份
  const user = os.userInfo();
  const identity = createHash('sha256')
    .update(JSON.stringify([process.platform, user.uid, user.username, user.homedir]))
    .digest('hex');
  const port = DYNAMIC_PORT_MIN + (Number.parseInt(identity.slice(0, PORT_HASH_HEX_LENGTH), 16) % DYNAMIC_PORT_COUNT);
  const signature = `ccw-instance:${identity}\n`;
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.end(signature, () => socket.destroy());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: HOST, port, exclusive: true }, resolve);
    });
  } catch (error) {
    const isOwned = errorCode(error) === 'EADDRINUSE' && (await isOwner(port, signature));
    throw new Error(isOwned ? 'instance-already-running' : 'instance-lock-unavailable', { cause: error });
  }
  server.unref();
  return {
    /** 释放单实例锁 */
    release: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

/** 核验端口占用者的身份 */
function isOwner(port: number, signature: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: HOST, port });
    let response = '';
    const finish = (isMatch: boolean) => {
      socket.destroy();
      resolve(isMatch);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(OWNER_PROBE_TIMEOUT_MS, () => finish(false));
    socket.on('error', () => finish(false));
    socket.on('end', () => finish(response === signature));
    socket.on('data', (chunk: string) => {
      response += chunk;
      if (response.length >= signature.length) finish(response === signature);
    });
  });
}
