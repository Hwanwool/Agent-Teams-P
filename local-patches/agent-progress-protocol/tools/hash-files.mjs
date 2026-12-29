#!/usr/bin/env node
/**
 * 只读 SHA-256 清单辅助脚本（t1 证据用；不写文件、不修改目标）。
 * 用法：node agent-progress-protocol/tools/hash-files.mjs <文件> [更多文件...]
 * 输出每行：<大写十六进制 SHA-256>  <路径>
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const files = process.argv.slice(2);
if (files.length === 0) {
  process.stderr.write('用法: node agent-progress-protocol/tools/hash-files.mjs <文件> [更多文件...]\n');
  process.exitCode = 2;
} else {
  let failed = false;
  for (const file of files) {
    try {
      const digest = createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();
      process.stdout.write(`${digest}  ${file}\n`);
    } catch (error) {
      process.stderr.write(`[hash-files] 读取失败（只读，未写入） ${file}: ${error.message}\n`);
      failed = true;
    }
  }
  if (failed) process.exitCode = 2;
}
