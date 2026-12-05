#!/usr/bin/env node
/**
 * 本地发布前检查（对应 DSH Plugin Standard 的可执行项里，本插件能静态验证的部分）：
 * 单点真相命名、产物存在、bundle patch 形状、许可证与 README 安装命令齐备。
 */
import { readFile, access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []

const read = (path) => readFile(join(root, path), 'utf8')
const exists = async (path) => {
  try {
    await access(join(root, path))
    return true
  } catch {
    return false
  }
}

const manifest = JSON.parse(await read('package.json'))
const client = await read('client.js')
const patch = await read('cordis.patch.yml')

for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'assets/logo.svg', 'README.md', 'LICENSE']) {
  if (!(await exists(file))) failures.push(`缺少产物：${file}`)
}

if (manifest.private === true) failures.push('package.json 不应带 private: true')
if (manifest.license !== 'MIT') failures.push('许可证应为 MIT')
if (manifest.type !== 'module') failures.push('package.json 必须声明 "type": "module"')
if (!manifest.dsh?.bundle?.patch) failures.push('缺少 dsh.bundle.patch')
if (manifest.dsh?.client?.platform !== 'web') failures.push('缺少 dsh.client.platform = web')

const exportsTable = manifest.exports ?? {}
for (const [key, target] of Object.entries(exportsTable)) {
  if (!(await exists(target))) failures.push(`exports["${key}"] 指向不存在的文件：${target}`)
}

const clientId = /id:\s*'([^']+)'/.exec(client)?.[1]
if (clientId !== manifest.name) failures.push(`client id (${clientId}) 与包名 (${manifest.name}) 不一致`)

const patchName = /name:\s*([a-z0-9-]+)/.exec(patch)?.[1]
const patchId = /id:\s*([a-z0-9-]+)/.exec(patch)?.[1]
if (patchId !== manifest.name) failures.push(`cordis.patch.yml 的 id (${patchId}) 与包名不一致`)
if (patchName !== manifest.name) failures.push(`cordis.patch.yml 的 name (${patchName}) 与包名不一致`)
if (!patch.trimStart().startsWith('- ')) failures.push('cordis.patch.yml 必须是顶层数组')

if (!client.includes("ctx.effect")) failures.push('client 必须用 ctx.effect 管理注册与 DOM')
if (client.includes('dangerouslySetInnerHTML')) failures.push('client 不应使用 dangerouslySetInnerHTML')

const readme = await read('README.md')
if (!readme.includes(`ZarkKang/${manifest.name}`)) failures.push('README 缺少 GitHub 安装命令')

for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
  if (name.startsWith('@deepseek-ai/')) failures.push(`dependencies 不应包含 ${name}@${version}`)
}

if (failures.length > 0) {
  console.error('verify: FAILED')
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log('verify: OK')
