/* Musicx 语言清单
 * 新增语言：
 *   1. 复制 en-US.js 为 static/locales/<code>.js，修改 registerLocale 的 code 与词条；
 *   2. 在下方数组加一行（file 填相对站点根的路径，中文原文包 file 为 null）；
 *   3. 刷新页面即可在语言下拉框里看到，无需改动其它代码。
 */
window.MUSICX_LOCALES = [
  {
    code: "zh-CN",
    label: "简体中文",
    shortLabel: "中",
    htmlLang: "zh-CN",
    file: null
  },
  {
    code: "en-US",
    label: "English",
    shortLabel: "EN",
    htmlLang: "en",
    file: "./static/locales/en-US.js"
  }
];
