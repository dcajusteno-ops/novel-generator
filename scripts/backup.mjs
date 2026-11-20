#!/usr/bin/env node
/**
 * 数据库热备份：VACUUM INTO data/backup-<时间戳>.db
 *   node scripts/backup.mjs
 *   node scripts/backup.mjs data/my-copy.db
 *
 * 修复/重跑检测之前先跑一次，出问题可以直接换回这个文件。
 */
import { backupTo, closeDb } from "../src/core/db/driver.ts";

const target = process.argv[2];
const out = backupTo(target);
closeDb();
console.log(`备份完成：${out}`);
