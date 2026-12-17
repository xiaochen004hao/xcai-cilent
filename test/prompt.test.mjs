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

test('配置：环境变量字符串会转成数值/布尔', () => {
  const c = loadConfig({ echoLimit: '12', echoWindowMs: '0', isNetworking: 'false' });
  assert.equal(c.echoLimit, 12);
  assert.equal(c.echoWindowMs, 0);
  assert.equal(c.isNetworking, false);
});
