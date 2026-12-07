# 星米桌宠 2.0 (Xingmi Desktop Pet 2.0)

轻量、丝滑的 Windows 10/11 原生透明桌宠，基于 **C# (.NET 8) + WinForms + DWM 透明直通 WebView2** 打造；默认内置「**兜帽基米**」28 动作完全体皮肤。既可独立在桌面陪伴摸鱼，也能通过零反代、零扫进程的原生 Sidecar 桥接实时联动 **Antigravity** 工作态、输入框虚拟窗沿与双面用量看板。

> **开源与放养声明**：本仓库采用 **[CC BY-NC-SA 4.0](./LICENSE)** 协议开源，**仅限非商业使用，禁止任何形式的商用或二次打包售卖**。本项目为个人兴趣作品，**按现状提供（AS IS）**，主打放养模式，不承诺长期维护或响应功能定制需求，欢迎自行 Fork 修改。想看背后的制作经历与“许愿式开发”故事，欢迎移步 **[作者碎碎念.md](./作者碎碎念.md)**。

---

## 快速开始（点直链只下压缩包，开箱即用）

> ⚠️ **下载提示**：普通玩家直接点下面两个**直链按钮**即可，**不要点右上角绿色的 `<> Code → Download ZIP`**（那会下载整套源码与工程文件，里面没有编译好的 `.exe`）。

| 版本 | 一键直链下载（仅压缩包） | 体积 | 适用场景与环境要求 |
| :--- | :--- | :---: | :--- |
| **轻量单文件版（推荐首选）** | **[⬇️ 直接下载轻量版 ZIP](https://github.com/Fractal0827/xingmi-pet-2/releases/latest/download/XingmiPet-win-x64-portable.zip)** | ~20 MB | 极简 5 件套单文件；需 .NET 8 桌面运行时（双击一键脚本可通过 `winget` 或微软官方直链全自动补装） |
| **独立免环境版（兜底）** | **[⬇️ 直接下载独立版 ZIP](https://github.com/Fractal0827/xingmi-pet-2/releases/latest/download/XingmiPet-win-x64-standalone.zip)** | ~78 MB | 已内置完整 .NET 8 运行时；无管理员权限、离线或不想装环境时解压即跑 |

- 📦 查看全部历史版本、更新说明与 `SHA256SUMS.txt` 校验值：**[Releases 发布页](https://github.com/Fractal0827/xingmi-pet-2/releases/latest)**

1. 将压缩包**完整解压**到任意目录（不要在压缩包预览中直接运行）。
2. 双击根目录的 **`首次配置环境与AGY插件.bat`**，一键检测并自动补齐所需环境（.NET 8 / WebView2 / Node 适配），同时写入 Antigravity 桥接插件。
3. 使用 Antigravity：重启 Antigravity 即可自动拉起桌宠；不装 Antigravity 也可直接双击 **`XingmiPet.exe`** 独立运行。

### 常用交互

- **单击头顶**：摸头；**三连戳身体**：炸毛反应；**悬停滚轮**：无抖平滑缩放。
- **双击猫猫**：弹出/收起双面数据看板（点击看板空白区切换 实时页 / 历史热力图页）。
- **拎起拖拽**：144Hz 单摆物理，拖放至任意窗口顶沿、任务栏或 Antigravity 输入框顶沿。
- **左键托盘图标 / 右键猫猫**：打开控制台（缩放、半径可视预览、落点模式、多皮肤热切、音效与 28 动作测试台）。

---

## 核心特性

- **DWM 硬件直通透明合成**：`WS_EX_NOREDIRECTIONBITMAP` 透明宿主 + 硬件加速 VP9 Alpha WebM 双缓冲零闪切播放，零黑边、不抢键鼠焦点。
- **28 动作 + 96 向全屏视线追踪**：全量由 `manifest.json` 驱动，涵盖右缘探头飞扑入场、摸头、三连戳、拎起单摆与液态变蔫、贴边打盹、魔术星空布退场。
- **双落点物理模式**：
  - **全屏重力吸附（默认）**：实时贴合可见窗口顶沿、任务栏与 Antigravity 对话输入框顶沿（多行打字跟随升降），关窗/挤顶触发自由落体与双档着地（含三点英雄着地）。
  - **随处微落（可选）**：松手抛物线微落，空地工作专享滑入式转椅。
- **全屏自动退让**：全屏游戏或全屏视频时自动隐身并暂停视频解码省资源。
- **Antigravity 原生遥测桥接（可选）**：零反代本地只读 RPC，头顶纯透明甜甜圈环带 5h/周配额动态岛 + 双击智能避让双面看板（实时精确上下文/缓存命中率/`tok/s` + 历史热力图与模型消耗榜）。
- **多皮肤热切换 & 精简音效**：内置真猫实录 / 合成猫叫 / 柔和风铃 3 套风格，支持自定义 `.wav` 导入。

---

## 自制皮肤与工具

想把自己的角色做成同等水准的多皮肤包？主程序零代码热插拔，放进 `data\Assets\Skins\<皮肤目录>\` 即可在控制台一键切换：

- 📖 完整画布规范、4 条防裁切安全红线、28 动作槽位与编码参数：**[自制皮肤指南.md](./自制皮肤指南.md)**
- 🛠️ 绿幕 MP4 一键转透明 VP9 Alpha WebM 附赠工具：**[tools/greenscreen_to_webm.py](./tools/greenscreen_to_webm.py)**

---

## 从源码构建与打包

前置条件：Windows 10/11 (x64) + [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0)。

```powershell
# 开发运行（自动读取仓库内 assets/skins/ 皮肤资产）
dotnet run --project src/XingmiPet/XingmiPet.csproj

# 一键构建轻量版 + 独立版 ZIP 与 SHA256SUMS.txt（输出到 dist/）
.\tools\package_release.bat
```

---

## 常见问题（FAQ）

- **首次启动弹出 Windows SmartScreen「已保护你的电脑」？**  
  个人开源项目无商业代码签名证书，属常见提示；点「更多信息」→「仍要运行」即可。源码与云端打包脚本均公开透明。
- **不装 Antigravity 可以用吗？**  
  可以，直接双击 `XingmiPet.exe` 即可作为纯桌面宠物使用全部动作、物理、追眼与音效功能。
- **支持 macOS / Linux 吗？**  
  目前仅支持 Windows 10 / 11 (x64)。

---

## 致谢与版权声明

- 本仓库整体采用 **[CC BY-NC-SA 4.0](./LICENSE)** 非商业开源许可。
- 默认内置皮肤「**兜帽基米**」为非商业融合二创：原始形象源自 **[古明四季](https://space.bilibili.com/116292090)**（UID `116292090`），表情包造型参考社区匿名投稿二创（遵循投稿者「不署名」意愿，收录于 **[lmy414/ai-girl-stickers #133](https://github.com/lmy414/ai-girl-stickers/issues/133)**「蓝色大肥鱼」整理站），配色与角色设定融合参考 **[ZipZipPipe（胖次狐）](https://space.bilibili.com/4168597)** 的 Gemini 娘（设定板参考 [lmy414/ai-chan-sheets](https://github.com/lmy414/ai-chan-sheets)）。严禁商用；任一原作者如认为不妥，请提 Issue 立即删除。
- 完整的第三方组件、MIT 真猫实录音效与 10 个参考开源项目（`CrossPet`、`antigravity-pet`、`dsh-pet-indesktop`、`dsh-pet`、《虚拟桌宠模拟器》等）详细致谢，请参阅 **[致谢与开源声明.md](./致谢与开源声明.md)**。

---

## 在线自由演示区（28 动作交互体验台）

无需下载安装包，直接在浏览器里上手撸猫、测试 96 向追眼、拖动模拟窗口看高空三点英雄着地与魔术星空布退场：

- 🌐 **在线直接试玩（GitHub Pages）**：**[https://fractal0827.github.io/xingmi-pet-2/](https://fractal0827.github.io/xingmi-pet-2/)**
- 💻 **本地离线试玩**：克隆或下载本仓库后，直接双击根目录的 **[index.html](./index.html)** 即可在浏览器中打开完整体验台。

> 演示区玩法速览：在沙盒内移动鼠标体验 96 向追眼；单击头顶摸头、三连戳炸毛、按住拎起单摆；点击「窗沿坐下」后拖动模拟小窗到高处点红点关窗，即可触发自由落体三点英雄着地；页面底部 28 张动作卡片均可单独点击试看。
