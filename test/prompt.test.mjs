import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSystemPrompt, loadConfig } from '../src/config.js';

test('系统提示词：占位符已替换，机械协议齐全', () => {
  const prompt = loadSystemPrompt(loadConfig({ name: 'XCAI' }));
  assert.ok(!prompt.includes('{{TOOL_DEFINITIONS}}'), '占位符必须已被替换');
  assert.match(prompt, /:\[>/, '必须说明工具调用标记');
  assert.match(prompt, /【SILENCE】/, '必须有沉默标记');
  assert.match(prompt, /<系统事件>/, '必须说明系统事件');
  assert.match(prompt, /回声/, '必须说明回声接力');
  assert.match(prompt, /runPython/, '必须带上工具定义');
});

test('系统提示词：精简版不再是巨型提示词', () => {
  const prompt = loadSystemPrompt(loadConfig({ name: 'XCAI' }));
  // 2026-12-18 工具扩容（ccw/stickers/ccwsearch/square/teamup 等入清单）→ 上限 8000 → 9000
  assert.ok(prompt.length < 9000, `提示词过长: ${prompt.length} 字符`);
});

test('系统提示词：改名后替换名字', () => {
  const prompt = loadSystemPrompt(loadConfig({ name: '小X' }));
  assert.match(prompt, /小X/);
  assert.ok(!prompt.includes('XCAI：'), '前缀说明里的名字也应替换掉');
});

test('系统提示词：不再硬编码 GLM 网页版"自带联网"能力，能力口径由每轮规则提醒/状态块按模型下发', () => {
  const prompt = loadSystemPrompt(loadConfig({ name: 'XCAI' }));
  assert.doesNotMatch(prompt, /是你自带的联网能力/, '不能写死联网能力（AMD 主模型没有联网）');
  assert.doesNotMatch(prompt, /联网检索由平台自动完成/, '不能写死平台联网');
  assert.match(prompt, /自带联网/, '只保留条件说明：以每轮状态/规则提醒为准');
  assert.match(prompt, /没有联网能力/, '明确没有联网时该怎么说');
  assert.match(prompt, /当前是纯文本模型看不了图/, '视觉能力按模型下发');
});

test('配置：环境变量字符串会转成数值/布尔（chatglmNetworking 兼容旧 isNetworking）', () => {
  const c = loadConfig({ echoLimit: '12', echoWindowMs: '0', isNetworking: 'false' });
  assert.equal(c.echoLimit, 12);
  assert.equal(c.echoWindowMs, 0);
  assert.equal(c.isNetworking, false);
  assert.equal(c.chatglmNetworking, false);
  const c2 = loadConfig({ thinking: 'nope' });
  assert.equal(c2.thinking, 'fast', '未知思考档位回落到最低档 fast');
  const c3 = loadConfig({});
  assert.equal(c3.mainProvider, 'amd');
  assert.equal(c3.model, 'DeepSeek-V4.1-Flash');
});
