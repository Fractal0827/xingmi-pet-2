/**
 * 星米桌宠 2.0 轻量 Hook：仅用于零延迟上报当前焦点会话 ID 与最近一次工具名，
 * 不直接判断完成/待审批（宏观运行与防假完成全部交由 Sidecar 只读本地 RPC 权威裁决）。
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { raw += c; });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(raw));
  });
}

function walkUpToParent(startPath, marker) {
  if (!startPath || typeof startPath !== 'string') return '';
  let cur = startPath;
  for (let i = 0; i < 10; i++) {
    const p = dirname(cur);
    if (basename(cur) === marker && existsSync(p)) return p;
    if (p === cur) break;
    cur = p;
  }
  return '';
}

function resolveAppDataDir(payload) {
  return process.env.ANTIGRAVITY_APP_DATA_DIR
    || walkUpToParent(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'sidecar_data')
    || walkUpToParent(process.env.PLUGIN_DATA, 'plugin_data')
    || walkUpToParent(payload?.artifactDirectoryPath, 'brain')
    || walkUpToParent(payload?.transcriptPath, 'brain')
    || join(homedir(), '.gemini', 'antigravity');
}

async function main() {
  try {
    const raw = await readStdin();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const cid = String(payload?.conversationId || '').trim();
    if (cid) {
      const appData = resolveAppDataDir(payload);
      const outDir = join(appData, 'sidecar_data', 'xingmi-pet-bridge');
      mkdirSync(outDir, { recursive: true });
      const toolName = String(payload?.toolName || payload?.toolCall?.name || '').trim();
      const record = {
        conversationId: cid,
        workspacePaths: Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [],
        modelName: String(payload?.modelName || ''),
        lastUserInput: String(payload?.lastUserInput || '').slice(0, 260),
        hookEventName: String(payload?.hookEventName || ''),
        toolName,
        updatedMs: Date.now(),
        updatedAt: new Date().toISOString(),
      };
      const tmp = join(outDir, `active_session.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(record), 'utf8');
      renameSync(tmp, join(outDir, 'active_session.json'));
    }
  } catch {
    // Never block Antigravity agent loop
  }
  process.stdout.write('{}\n');
}

await main();
