#!/usr/bin/env node
/**
 * 端到端验证：群聊里发图 → 机器人下载 → 上传 chatglm → GLM 看图回答。
 *
 * 用 DemoDriver 模拟群聊，不连 KukeChat；会真实消耗 1 次模型调用。
 * 用法：node tools/selftest-image-chat.mjs [图片URL]
 */
import { XCAIBot } from '../src/bot.js';
import { DemoDriver } from '../src/drivers.js';
import { loadConfig } from '../src/config.js';

const IMAGE_URL = process.argv[2] || 'https://www.baidu.com/img/flexible/logo/pc/result.png';

const cfg = loadConfig();
if (!cfg.chatglmRefreshToken) {
  console.error('缺少 CHATGLM_REFRESH_TOKEN（写在 .env 里）');
  process.exit(1);
}

const bot = new XCAIBot({ chatDriver: 'demo', logLevel: 'info' });
const driver = new DemoDriver({ log: (...a) => console.log('[demo]', ...a) });

const sent = [];
driver.sendMessage = async (cid, content) => { sent.push(content); };
driver.getMessages = async () => [];
driver.getGroupTitle = async () => '测试群';
driver.sendDirectMessage = async () => {};

await bot.attachDriver(driver);

console.log(`模拟群消息：一张图 + 「这图里是什么？」\n图片: ${IMAGE_URL}\n`);
await bot.handleEvent('message.created', {
  id: 'test-1',
  conversation_id: 'demo-group',
  sender_id: 88,
  sender_display_name: '小明',
  type: 'image',
  content: `<img src="${IMAGE_URL}"/>`,
});

await bot.handleEvent('message.created', {
  id: 'test-2',
  conversation_id: 'demo-group',
  sender_id: 88,
  sender_display_name: '小明',
  type: 'text',
  content: '这图里是什么？一句话',
});

console.log('\n=== 机器人发出的消息 ===');
for (const m of sent) console.log('-', m);
console.log('\n结论:', sent.some((m) => /(图|画面|logo|百度|标志|字样)/i.test(m)) ? '✅ 模型读到了图' : '❓ 需要人工确认');
