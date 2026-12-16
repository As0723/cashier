# 全新一人付收银台

独立 Node.js 18+ / Vercel 项目。页面仅显示金额输入框与立即支付按钮，不展示后台套餐列表。

## 运行
```bash
npm install
npm start
```

## 服务端环境变量
- `opcpay_api_key`：第一把一人付 API Key（必填）
- `OPCPAY_API_KEY_2`：第二把一人付 API Key（可选）
- `OPCPAY_SESSION_SECRET`：至少 32 字符的随机会话签名密钥
- `OPCPAY_BASE_URL`：默认 `https://ai6666.com/opcpay/api/pay/v1`

密钥只在服务端使用，不得放入前端、Git 或日志。

## 支付逻辑
每次创建订单前，服务端只读调用每把 Key 的 `capabilities()` 和 `product()`，从真实返回中提取 SKU 与价格。只有金额精确匹配唯一 SKU 时才调用 `purchase()`；零匹配、重复金额、API 查询失败均拒绝创建订单。浏览器回跳不是支付成功凭证。

当前收银台使用签名 HttpOnly 会话生成服务端 userId，并由前端为一次提交生成 actionId，重试复用同一幂等编号。此匿名会话不等同于网站会员账号；若后续需要会员权益和核销，应接入正式登录与持久化数据库。
