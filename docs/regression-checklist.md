# 回归检查清单

结果来自本次实际执行；未跑的项目标注“未验证”，不填虚假勾选。

| # | 场景 | 步骤 | 预期 | 验证方式 | 结果 |
|---|------|------|------|----------|------|
| 1 | 低缩放跟随 | `pxPerSec=2`、`dpr=2`，连续推进 40 帧 | `viewOrigin` 无台阶、每帧步长恒定 | `node --test tests/bugfix_regression_test.mjs` | 待运行 |
| 2 | 歌词轨点击 | 歌词轨内 y=40；时间尺 y=10；音频轨 y=120 | 前者不 seek，后两者允许 seek | `node --test tests/bugfix_regression_test.mjs` | 待运行 |
