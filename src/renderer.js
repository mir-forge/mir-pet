/**
 * MIR 插件渲染层入口（plugin.json 的 `main` 指向本文件）。
 *
 * 与 main-main.js 同一套**破缓存入口 shim** 约定：MIR 加载入口时会带 `?v=&t=`，
 * 但入口里静态 import 的 `src/renderer-app.js` 会命中浏览器模块缓存；显式动态 import
 * 加 `?t=` 可以让「切换历史版本 / 重载插件」立刻生效。
 *
 * 真正的纯 DOM 实现在 src/renderer-app.js（零依赖、不 import Vue/Pinia）。
 */

const entryUrl = new URL(`./renderer-app.js?t=${Date.now()}`, import.meta.url).href
const impl = await import(entryUrl)

export function activate(ctx, options) {
  return impl.activate(ctx, options)
}

export function deactivate(ctx, options) {
  return typeof impl.deactivate === 'function' ? impl.deactivate(ctx, options) : undefined
}
