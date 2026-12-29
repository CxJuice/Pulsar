const fs = require('node:fs');
const path = require('node:path');

// Diagnostics are best-effort. Never block the editor or change a completed
// service request's result because the log is unavailable.
function createAppLog(filename, maxBytes = 4 * 1024 * 1024) {
  const pending = [];
  let timer, writing;
  try { fs.mkdirSync(path.dirname(filename), { recursive: true }); }
  catch { /* An inaccessible profile should not make diagnostics fatal. */ }

  async function append(text) {
    try {
      const info = await fs.promises.stat(filename).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info && !info.isFile()) return;
      if (info && info.size + Buffer.byteLength(text) > maxBytes) {
        await fs.promises.rename(filename, `${filename}.1`);
      }
      await fs.promises.appendFile(filename, text);
    } catch { /* Keep a bounded queue and retry with the next batch. */ }
  }

  async function flush() {
    clearTimeout(timer);
    timer = undefined;
    while (pending.length || writing) {
      if (!writing) {
        writing = append(pending.splice(0).join('')).finally(() => { writing = undefined; });
      }
      await writing;
    }
  }

  function write(message) {
    if (pending.length === 256) pending.shift();
    pending.push(`${new Date().toISOString()} ${String(message).slice(0, 1024).replace(/[\r\n]+/g, ' ')}\n`);
    if (!timer && !writing) {
      timer = setTimeout(flush, 200);
      timer.unref();
    }
  }

  return { write, flush };
}

module.exports = { createAppLog };
