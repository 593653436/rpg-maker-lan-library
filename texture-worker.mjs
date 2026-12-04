import { parentPort, workerData } from 'node:worker_threads';
import { downscalePng } from './texture-compat.mjs';

const buf = Buffer.isBuffer(workerData.buffer)
  ? workerData.buffer
  : Buffer.from(workerData.buffer.buffer, workerData.buffer.byteOffset, workerData.buffer.byteLength);
const out = downscalePng(buf, workerData.maxSize);
parentPort.postMessage(out);
