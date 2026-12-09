// 큰 파일 암복호화를 화면이 멈추지 않도록 별도 스레드에서 처리
import { encryptFile, decryptFile } from './mtproto.js';

self.onmessage = (e) => {
  const { id, op, data, meta } = e.data;
  let last = 0;
  const progress = (p) => { if (p - last >= 0.05) { last = p; self.postMessage({ id, progress: p }); } };
  try {
    if (op === 'enc') {
      const r = encryptFile(new Uint8Array(data), progress);
      self.postMessage({ id, result: r }, [r.data.buffer]);
    } else {
      const out = decryptFile(new Uint8Array(data), meta, progress);
      self.postMessage({ id, result: out }, [out.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, error: err.message });
  }
};
