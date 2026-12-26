import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const root = mkdtempSync(join(tmpdir(),'operations-backup-'))
process.env.DATA_DIR = root
const {backupHistory} = await import('../server/operation-history')
try {
  const backup = join(root,'backup')
  const report = join(root,'summary')
  const file = join(report,'backup.jsonl')
  const collect = join(root,'collect.sh')
  mkdirSync(backup)
  const script = readFileSync(new URL('./backup-daily.sh',import.meta.url),'utf8')
    .replaceAll('/opt/mapletools-backup',backup)
    .replaceAll('/var/lib/mapletools-operations',report)
    .replaceAll('/usr/local/bin/mapletools-backup-collect.sh',collect)
    .replaceAll('/var/log/mapletools-backup.log',join(root,'backup.log'))
    .replaceAll('/opt/mapletools-data/web.db',join(root,'web.db'))
    .replace('install -d -o root -g mapletools -m 0750','mkdir -p')
    .replace('chgrp mapletools "$temp" && ','')
    .replace('chown mapletools:mapletools','true')
  assert(script.includes('COLLECT='+collect) && script.includes('DIR='+backup) && script.includes('REPORT_DIR='+report))
  const run = (command:string) => {
    writeFileSync(collect,'#!/bin/sh\n'+command+'\n',{mode:0o700})
    return spawnSync('bash',['-c',script],{encoding:'utf8'}).status
  }
  assert.equal(run('echo fixture | gzip'),0)
  const success = backupHistory(file)![0]
  assert.equal(success.result,'success')
  assert(success.bytes>0)
  assert.notEqual(run('echo invalid'),0)
  assert.equal(backupHistory(file)![0].stage,'verify')
  assert.equal(backupHistory(file)![0].result,'failed')
  assert.equal(run('exit 17'),17)
  assert.equal(backupHistory(file)![0].stage,'collect')
  for(let i=0;i<12;i++) assert.equal(run('exit 17'),17)
  assert.equal(backupHistory(file)![0].repeats,13)
  for(let i=0;i<12;i++) assert.equal(run('echo fixture | gzip'),0)
  assert.equal(readFileSync(file,'utf8').trim().split('\n').length,10)
  rmSync(report,{recursive:true})
  writeFileSync(report,'blocked')
  assert.equal(run('echo fixture | gzip'),0)
  assert.equal(run('exit 17'),17)
  console.log('PASS: backup success, bad gzip, collect failure, report failure preserves exit status')
} finally { rmSync(root,{recursive:true,force:true}) }
