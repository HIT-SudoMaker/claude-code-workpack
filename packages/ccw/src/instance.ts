import { createHash } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';

import { errorCode, publishInstanceSocket } from './machine.js';

const OWNER_PROBE_TIMEOUT_MS = 500;
type ProbeResult = 'owner' | 'refused' | 'unknown';

/** 获取当前用户的单实例锁 */
export async function acquireInstance(): Promise<{ release(): Promise<void> }> {
  // 按系统用户确定实例身份
  const user = os.userInfo();
  const identity = createHash('sha256')
    .update(JSON.stringify([process.platform, user.uid, user.username, user.homedir]))
    .digest('hex');
  const signature = `ccw-instance:${identity}\n`;
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.end(signature, () => socket.destroy());
  });
  const listen = (endpoint: string) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: endpoint, exclusive: true }, resolve);
    });
  const isAbandoned = async (endpoint: string) => {
    const result = await probeOwner(endpoint, signature);
    if (result === 'owner') throw new Error('instance-already-running');
    return result === 'refused';
  };
  let removeSocket: (() => Promise<void>) | undefined;
  try {
    if (process.platform === 'darwin') {
      removeSocket = await publishInstanceSocket(identity, user.uid, listen, isAbandoned);
    } else {
      const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\ccw-${identity}` : `\0ccw-${identity}`;
      await listen(endpoint).catch(async (error: unknown) => {
        if (errorCode(error) === 'EADDRINUSE') await isAbandoned(endpoint);
        throw error;
      });
    }
  } catch (error) {
    if (server.listening) server.close();
    if (errorCode(error) === 'instance-already-running') throw error;
    throw new Error('instance-lock-unavailable', { cause: error });
  }
  server.unref();
  return {
    /** 释放单实例锁 */
    async release() {
      await new Promise<void>((resolve, reject) => {
        server.close(error => {
          if (error) reject(error);
          else resolve();
        });
      });
      await removeSocket?.();
    },
  };
}

/** 核验本机端点的实例标识 */
function probeOwner(endpoint: string, signature: string): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: endpoint });
    let response = '';
    const finish = (result: ProbeResult) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    socket.setEncoding('utf8');
    const timer = setTimeout(() => finish('unknown'), OWNER_PROBE_TIMEOUT_MS);
    socket.on('error', error => {
      if (errorCode(error) === 'ECONNREFUSED') return finish('refused');
      clearTimeout(timer);
      reject(error);
    });
    socket.on('end', () => finish('unknown'));
    socket.on('data', (chunk: string) => {
      response += chunk;
      if (response.length >= signature.length) finish(response === signature ? 'owner' : 'unknown');
    });
  });
}
