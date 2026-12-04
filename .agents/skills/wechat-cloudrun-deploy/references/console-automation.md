# 控制台自动化片段

这些片段是在真实 Chrome 会话里逐个试出来的。控制台是 React + Chakra + react-select，**合成事件大多无效**，顺序和选择器比“像人一样点”更重要。

## 通用：先定位再动手

- 页面 tab id 会变；操作前先 `tab list` 再 `tab select <id>`。
- 浮动营销气泡会挡住点击（`._sdk-entrance-btn__icon-animate`、`.app-registry-fe-bubble__inner`），先 `remove()` 再点。
- 控制台弹窗不在无障碍树里，按 CSS 选择器找 `input[placeholder=...]` 或按按钮文字找。
- 页面异步渲染，`body.innerText` 常常读不到新区块；等 3–6 秒再读，或读具体 DOM。

## react-select（选镜像 tag / 选 APPID）

键盘选择会回弹，必须打开菜单再点选项：

```js
() => {
  const input = document.querySelectorAll('input')[1]; // 按页面结构调整
  const key = Object.keys(input).find(k => k.startsWith('__reactFiber$'));
  let fiber = input[key];
  while (fiber && typeof fiber.stateNode?.openMenu !== 'function') fiber = fiber.return;
  if (!fiber) return 'no select';
  fiber.stateNode.openMenu();
  return 'opened';
}
```

等 2–3 秒后点菜单项（菜单项没有 `role=option`）：

```js
() => {
  const tag = 'e295711';
  const el = [...document.querySelectorAll('div')]
    .find(e => e.children.length === 0 && e.textContent.trim() === tag);
  if (!el) return 'not found';
  for (const type of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  return 'picked';
}
```

## 端口输入框

部署页有多个 `input`，端口是 `input[type=number]`。用原生 setter + `input`/`change` 事件，或直接用 fill 工具按标签“端口”填 3000。

## Chakra 开关（开放接口服务等）

隐藏的 `input` 上派发 click 不生效，要点它的父节点：

```js
() => {
  const input = [...document.querySelectorAll('label.chakra-switch input')][0];
  input.parentElement.click();   // 会弹确认框
  return 'toggled';
}
```

## 环境变量：行模式 + 限定保存按钮

JSON 模式用原型 setter 注入文本**不会进 React state**，保存后仍是旧值。可靠做法是行模式逐行删/改，再点环境变量卡片自己的「保存」：

```js
// 删除所有 COS_ 开头的行
() => {
  for (let i = 0; i < 10; i++) {
    const row = [...document.querySelectorAll('input[placeholder=key]')]
      .map(el => el.parentElement)
      .find(r => r.querySelector('input').value.startsWith('COS_'));
    if (!row) break;
    row.querySelector('svg').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }
  return [...document.querySelectorAll('input[placeholder=key]')].map(i => i.value).join(',');
}
```

保存按钮必须限定在卡片内，否则会点到页面上别的「保存」：

```js
() => {
  const label = [...document.querySelectorAll('*')]
    .find(e => e.children.length === 0 && e.textContent.trim() === '环境变量');
  let card = label;
  // 向上找到第一个“只有 1 个保存按钮且含环境变量行”的祖先
  for (let i = 0; i < 8; i++) {
    card = card.parentElement;
    const saves = [...card.querySelectorAll('button')].filter(b => b.textContent.trim() === '保存');
    if (saves.length === 1 && card.querySelectorAll('input[placeholder=key]').length > 0) break;
  }
  [...card.querySelectorAll('button')].find(b => b.textContent.trim() === '保存').click();
  return 'save-clicked';
}
```

随后会出现「保存修改信息吗？」→ 点「确定」。保存成功会自动创建 `server config change` 版本，60–90 秒上线。**验证要看重新加载后的值**，不要看当前 DOM。

## CAM 策略（Monaco）

策略详情页有两个「编辑」：第一个改名称/描述，第二个进语法编辑。

```js
() => { window.monaco.editor.getModels()[0].setValue(JSON.stringify(policy, null, 2)); return 'set'; }
```

保存后版本号 +1。注意部分 action 在编辑器里不存在（例如 `cos:DeleteMultipleObject` 会报“接口不存在”）。

## 小程序后台域名

「开发管理 → 开发设置 → 服务器域名」的八个 `.url_area` 是 contenteditable，顺序为 request / socket / uploadFile / downloadFile / udp / tcp / DNS 预解析 / 预连接。保存要管理员扫码。

## 必须人工的步骤

- 云托管开启/关闭重要能力时的**短信 MFA**。
- 消息推送、域名修改的**管理员扫码**。
- 微信登录二维码。

自动化可以做到“把二维码打出来”，扫码这一步交给用户，并在之后**验证结果**（读配置行、调接口），不要假设成功。

## 临时探针路由

排查线上问题时，加一个受 header 保护的 `/internal/xxx-probe` 比猜快得多：

```js
app.get('/internal/probe', async (req, reply) => {
  if (req.headers['x-debug-key'] !== process.env.DEBUG_KEY) return reply.code(404).send();
  return { ... };
});
```

用它把 `fetch` 原始状态码、证书路径、token 响应打出来。**最终镜像必须删掉**探针再构建，并且确认镜像 digest 变了。
