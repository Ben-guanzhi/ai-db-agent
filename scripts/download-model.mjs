/**
 * 大文件分块下载器：Range 请求 + 断点续传 + 自动重试（针对 hf-mirror 大 GGUF）
 * 用法: node scripts/download-model.mjs <url> <输出路径>
 */
import fs from 'node:fs';
import path from 'node:path';

const [url, outFile] = process.argv.slice(2);
if (!url || !outFile) { console.error('用法: node download-model.mjs <url> <输出>'); process.exit(1); }

const CHUNK = 32 * 1024 * 1024; // 32MB 分块
const MAX_RETRY_PER_CHUNK = 6;

async function getContentLength() {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, { method: 'HEAD' });
      const len = Number(r.headers.get('content-length') || 0);
      if (len > 0) return len;
    } catch { /* retry */ }
    await new Promise((res) => setTimeout(res, 2000));
  }
  return 0;
}

async function downloadChunk(start, end, attempt = 1) {
  try {
    const r = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
    if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length !== end - start + 1) throw new Error(`分块不完整: ${buf.length}/${end - start + 1}`);
    return buf;
  } catch (e) {
    if (attempt >= MAX_RETRY_PER_CHUNK) throw e;
    console.log(`  分块 ${start}-${end} 重试 ${attempt}/${MAX_RETRY_PER_CHUNK}: ${e.message}`);
    await new Promise((res) => setTimeout(res, 3000 * attempt));
    return downloadChunk(start, end, attempt + 1);
  }
}

async function main() {
  const total = await getContentLength();
  if (!total) { console.error('无法获取文件大小'); process.exit(1); }
  console.log(`总大小: ${(total / 1024 ** 3).toFixed(2)} GB，分块 ${(Math.ceil(total / CHUNK))} 个`);

  // 断点续传：已有文件长度即起点
  const existing = fs.existsSync(outFile) ? fs.statSync(outFile).size : 0;
  if (existing >= total) { console.log('文件已完整'); return; }
  const fh = fs.openSync(outFile, existing > 0 ? 'r+' : 'w');
  if (existing > 0) console.log(`断点续传：从 ${(existing / 1024 ** 3).toFixed(2)} GB 继续`);

  const t0 = Date.now();
  let downloaded = existing;
  for (let start = existing; start < total; start += CHUNK) {
    const end = Math.min(start + CHUNK - 1, total - 1);
    const buf = await downloadChunk(start, end);
    fs.writeSync(fh, buf, 0, buf.length, start);
    downloaded += buf.length;
    const pct = ((downloaded / total) * 100).toFixed(1);
    const speed = (downloaded - existing) / 1024 / 1024 / ((Date.now() - t0) / 1000);
    const etaMin = ((total - downloaded) / 1024 ** 2 / Math.max(speed, 0.1) / 60).toFixed(0);
    process.stdout.write(`\r${pct}%  ${(downloaded / 1024 ** 3).toFixed(2)}GB  ${speed.toFixed(1)} MB/s  ETA ${etaMin}min   `);
  }
  fs.closeSync(fh);
  console.log(`\n完成: ${outFile} (${(total / 1024 ** 3).toFixed(2)} GB, 用时 ${Math.round((Date.now() - t0) / 60000)} 分钟)`);
}

main().catch((e) => { console.error('\n失败:', e.message); process.exit(1); });
