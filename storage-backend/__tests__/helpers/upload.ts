import { createHash } from 'crypto';
import net from 'net';

export const MiB = 1024 * 1024;

export const checksum = (content: Buffer): string =>
  createHash('sha256').update(content).digest('hex');

export const encodeName = (name: string): string => Buffer.from(name).toString('base64url');

export async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!condition()) throw new Error('The condition was not met in time');
}

export interface UploadOptions {
  /** Send the body in chunks, without announcing its length */
  chunked?: boolean;
  /** Announce this length instead of the real one */
  contentLength?: number;
  /** Leave out the end of the multipart body */
  unterminated?: boolean;
  /** Do not send this many bytes of the end, though they are announced */
  withheld?: number;
  /** Ask the server to close the connection after its answer, as the BFF does */
  close?: boolean;
}

/**
 * Uploads over a plain socket, which looks at the answer only after everything is sent, as a
 * browser does.
 */
export function startUpload(
  port: number,
  url: string,
  content: Buffer,
  { chunked, contentLength, unterminated, withheld = 0, close = true }: UploadOptions = {},
): { socket: net.Socket; response: Promise<{ status: number; body: any }> } {
  const body = Buffer.concat([
    Buffer.from(
      '--b\r\nContent-Disposition: form-data; name="file"; filename="upload.bin"\r\n' +
        'Content-Type: application/octet-stream\r\n\r\n',
    ),
    content,
    Buffer.from(unterminated ? '' : '\r\n--b--\r\n'),
  ]);
  const socket = net.connect(port, '127.0.0.1');
  const response = new Promise<{ status: number; body: any }>((resolve, reject) => {
    const received: Buffer[] = [];
    const finish = () => {
      const text = Buffer.concat(received).toString();
      const status = Number(text.split(' ')[1]);
      if (!status) return reject(new Error('Connection closed without an answer'));
      socket.destroy();
      return resolve({ status, body: JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4)) });
    };
    socket.on('error', reject);
    socket.on('close', finish);
    socket.pause();
    // The server may receive the headers and all of a small body at once
    socket.cork();
    socket.write(
      `POST ${url} HTTP/1.1\r\nHost: localhost\r\n${close ? 'Connection: close\r\n' : ''}` +
        'Content-Type: multipart/form-data; boundary=b\r\n' +
        (chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${contentLength ?? body.length}`) +
        '\r\n\r\n',
    );
    if (chunked) {
      for (let offset = 0; offset < body.length; offset += 100_000) {
        const chunk = body.subarray(offset, offset + 100_000);
        socket.write(`${chunk.length.toString(16)}\r\n`);
        socket.write(chunk);
        socket.write('\r\n');
      }
    }
    socket.write(chunked ? '0\r\n\r\n' : body.subarray(0, body.length - withheld), () => {
      socket.on('data', (data) => {
        received.push(data);
        if (!close) finish();
      });
      socket.resume();
    });
    socket.uncork();
  });
  // A test that aborts the upload does not look at the answer
  response.catch(() => undefined);
  return { socket, response };
}
