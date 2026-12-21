
const fs = require('fs');
const code = fs.readFileSync('E:/Tools/bili-ai-summary/asr-service/static/mermaid.min.js', 'utf8');
let src = code
  .replace(/globalThis\.(__esbuild_\w+)/g, '$1')
  .replace(/globalThis\[["'](__esbuild_\w+)["']\]/g, '$1');
try {
  const lib = new Function(src + '\n;return (typeof mermaid !== "undefined") ? mermaid : null;')();
  if (lib && lib.initialize) { lib.initialize({ startOnLoad: false, theme: 'dark' }); console.log('INIT OK, api:', typeof lib.render); }
  else console.log('LIB NULL');
} catch (e) { console.log('ERR:', e.message.slice(0, 120)); }
