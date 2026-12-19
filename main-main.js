/**
 * MIR 插件主入口（plugin.json 的 `mainMain` 指向本文件）。
 *
 * 本仓库**不需要 build**：源码即产物。真正的实现都在 `src/` 下，这里只做一层
 * 带时间戳的动态 import —— MIR 加载入口时会带 `?v=&t=` 破缓存，但同一路径下的
 * `src/main.js` 会命中 Node 的模块缓存；显式加 `?t=` 可以让「切换历史版本」立刻生效。
 */

const entryUrl = new URL(`./src/main.js?t=${Date.now()}`, import.meta.url).href
const impl = await import(entryUrl)

export function activate(ctx, options) {
  return impl.activate(ctx, options)
}

export function deactivate(ctx, options) {
  return typeof impl.deactivate === 'function' ? impl.deactivate(ctx, options) : undefined
}
