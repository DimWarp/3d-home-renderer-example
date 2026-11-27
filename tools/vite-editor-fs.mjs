/**
 * 开发期"场景编辑器"的落盘中间件（只在 `vite dev` 下生效）。
 *
 * 浏览器不能直接写仓库文件，而"改完场景点保存、文件就更新"这件事必须真的发生，
 * 所以由开发服务器代写。两条口子，都限定在仓库内的两个目录：
 *
 *   POST /__editor/scene?path=scenes/showroom.json
 *        body = 场景 JSON。会解析一次（坏 JSON 直接 400，不把仓库写坏），
 *        然后用 2 空格缩进写回 —— 场景文件要能直接进 git diff。
 *   POST /__editor/asset?path=assets/<子目录>/<文件>.glb
 *        body = 二进制。原样写；父目录不存在就建。
 *
 * 安全边界：只允许 `assets/` 与 `scenes/`，路径解析后必须仍在仓库里（挡 `../`）。
 * 生产构建不带这个插件（`apply: 'serve'`），别人拿到静态站只能读。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_ROOTS = new Set(['assets', 'scenes']);
const MAX_BODY = 256 * 1024 * 1024;   // 一个 GLB 超过这个数，先怀疑选错文件

/** 解析成仓库内的绝对路径；越界或不在白名单就返回 null */
function safePath(root, rel) {
  if (typeof rel !== 'string' || !rel) return null;
  const abs = path.resolve(root, rel);
  const inside = path.relative(root, abs);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
  const top = inside.split(path.sep)[0];
  if (!ALLOWED_ROOTS.has(top)) return null;
  return abs;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const send = (res, status, text, type = 'text/plain; charset=utf-8') => {
  res.statusCode = status;
  res.setHeader('content-type', type);
  res.end(text);
};

export function editorFs() {
  let root = process.cwd();
  return {
    name: 'h3d-editor-fs',
    apply: 'serve',
    configResolved(config) {
      root = config.root;
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith('/__editor/')) return next();

        if (url.pathname === '/__editor/ping') {
          send(res, 200, 'h3d-editor');
          return;
        }
        if (req.method !== 'POST') {
          send(res, 405, '只接受 POST');
          return;
        }

        const file = url.searchParams.get('path') ?? url.searchParams.get('file');
        const target = safePath(root, file);
        if (!target) {
          send(res, 400, `不允许写这个路径：${file ?? '(空)'}（只允许 assets/ 与 scenes/）`);
          return;
        }

        try {
          const body = await readBody(req);
          await fs.mkdir(path.dirname(target), { recursive: true });
          if (url.pathname === '/__editor/scene') {
            /* 先校验再落盘：一次坏 JSON 写进去，页面下次就打不开了 */
            const parsed = JSON.parse(body.toString('utf8'));
            await fs.writeFile(target, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
          } else if (url.pathname === '/__editor/asset') {
            await fs.writeFile(target, body);
          } else {
            send(res, 404, '未知接口');
            return;
          }
          send(res, 200, JSON.stringify({ ok: true, path: path.relative(root, target) }),
            'application/json; charset=utf-8');
        } catch (e) {
          send(res, 500, `写入失败：${e?.message ?? e}`);
        }
      });
    },
  };
}
