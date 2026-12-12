#!/usr/bin/env node
/**
 * GLM 链路自检（不打印 token）
 *
 *   $env:CHATGLM_REFRESH_TOKEN = "你的refresh_token"
 *   node tools/selftest-glm.mjs
 *
 * 验证：refresh 换 access → 创建 GLM-5.4 会话 → 首轮 → 多轮上下文（确定性校验）→ Pyodide 工具
 * 会真实消耗 3 次模型调用、产生一个 chatglm 会话（可忽略）。
 */
import { GLMBackend } from '../src/ai.js';
import { createToolRunner } from '../src/tools.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';

// 优先用 .env / 配置文件里的凭证（loadConfig 会加载项目根目录 .env）
const cfg = loadConfig();
const token = process.env.CHATGLM_REFRESH_TOKEN || cfg.chatglmRefreshToken;
if (!token) {
  console.error('请设置 CHATGLM_REFRESH_TOKEN（写入 .env 即可）');
  process.exit(1);
}

const logger = createLogger({ level: 'info', tag: 'SELFTEST' });

const backend = new GLMBackend({
  chatglmRefreshToken: token,
  model: 'glm-5.4',
  thinking: 'fast',
  historyLimit: 50,
  persistCredentials: false,
  storageDir: '.state',
}, (m) => logger.info(m));

logger.info('1/4 初始化 GLM 客户端…');
await backend.initialize('你是一个简洁的中文助手。需要复述信息时严格按原样回答。');

logger.info('2/4 首轮（会真实调用 GLM）…');
const r1 = await backend.ask('请记住这个数字：42。然后只回复两个字：收到');
console.log('\n>>> 首轮回复:', r1, '\n');
if (!r1 || !r1.trim()) throw new Error('GLM 返回空回复');

// 用"记住一个数字再回问"判定上下文，比"刚才我问了什么"更确定：
// 后者属于元提问，模型可能答"对话刚开始"，但不代表上下文丢失
// （已用 tools/probe-context.mjs 实测：仅靠 conversation_id 上下文即可维持）。
logger.info('3/4 验证多轮上下文（第二问不再重复系统提示词）…');
const r2 = await backend.ask('我刚才让你记住的数字是多少？只回复数字');
console.log('>>> 第二轮回复:', r2, '\n');
if (!/42/.test(r2)) {
  throw new Error(`多轮上下文未生效：第二轮没答出 42（实际：${r2.slice(0, 60)}）`);
}

logger.info('4/4 验证工具执行（runPython / Pyodide）…');
const runner = createToolRunner({ getOnlineUsers: async () => '[]', runPythonTimeout: 5000 });
const toolOut = await runner.run(':[>runPythonimport math; print(math.gcd(10437, 73389))');
console.log('>>> runPython 结果:', toolOut, '\n');
if (toolOut !== '3') throw new Error(`runPython 结果异常: ${toolOut}`);

logger.info('✅ 全部通过：refresh / GLM-5.4 对话 / 多轮上下文 / 工具执行 均正常');
