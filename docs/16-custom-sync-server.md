# 自建同步服务接口

[返回教程目录](README.md) · [返回项目主页](../README.md)

除了 S3，Swift 还可以把文档目录单向镜像到一台自己的服务器。这个页面是服务端需要实现的全部接口；客户端部分 Swift 已经内置，配套的 go-zero 服务端 [`swift-server`](https://github.com/JHJMK/swift-server) 已实现本协议并提供一键安装脚本。

> 协议版本：`/v1`。服务端实现下面四个同步请求，以及「从远端恢复」用的两个只读请求；不需要分片、签名或 WebSocket。

## 1. 地址与鉴权

在 Swift 设置 > 远端同步 里切到「自建服务」子 tab，打开「启用」，填写**服务地址**，例如：

```text
https://notes.example.com
https://notes.example.com/swift        ← 允许带路径前缀
```

- 必须是 `http://` 或 `https://`；省略协议时按 `https://` 处理；
- 不能带查询参数、片段或账号密码；
- 建议使用 HTTPS；自签证书需要系统信任。

**访问令牌**可选。填写后，Swift 在每个请求上带：

```http
Authorization: Bearer <访问令牌>
```

服务端可以按自己的方式校验；不填时 Swift 不发这个头（适合只在内网或 Tailscale 中部署的情况）。令牌不要写进日志。

## 2. 接口

所有路径都相对于「服务地址」：

| 方法 | 路径 | 请求体 | 成功 |
| --- | --- | --- | --- |
| `PUT` | `/v1/files/{path}` | 文件原始字节 | 2xx |
| `DELETE` | `/v1/files/{path}` | 无 | 2xx，或 404 |
| `PUT` | `/v1/probe/{id}` | `ok` | 2xx |
| `DELETE` | `/v1/probe/{id}` | 无 | 2xx，或 404 |
| `GET` | `/v1/index` | 无 | 2xx，JSON 文件清单 |
| `GET` | `/v1/files/{path}` | 无 | 2xx，文件原始字节 |

### 2.1 上传文件

```http
PUT /v1/files/我的知识库/文档.md HTTP/1.1
Host: notes.example.com
Authorization: Bearer <token>
Content-Type: text/markdown
Content-Length: 1234

<文件原始内容>
```

- `{path}` 是相对文档目录的路径，用 `/` 分隔；中文、空格等会做 URL 转义，服务端应使用**解码后**的路径；
- Swift 每次上传整个文件，没有分片、增量或压缩；
- 同一个文件在失败重试时可能被重复 PUT，服务端应保证幂等；
- 单次请求超时 2 分钟，附件较大时注意反向代理的 body 限制。

### 2.2 删除文件

```http
DELETE /v1/files/我的知识库/文档.md HTTP/1.1
Authorization: Bearer <token>
```

文件不存在返回 `404`，Swift 视为成功。删除只发生在本地彻底删除（或在应用外删除）之后；回收站中的文件仍会在远端保留。

### 2.3 测试连接

```http
PUT /v1/probe/probe-1764312000000000000
Content-Type: text/plain

ok
```

随后 Swift 会 `DELETE` 同一个路径。两步都成功才算「连接成功」。`probe` 对象不要和用户文件混在一起，建议存到单独的目录或直接丢弃。

### 2.4 恢复用的文件清单

```http
GET /v1/index
Authorization: Bearer <token>
```

成功时返回 `{"files":[{"path":"知识库/文档.md","size":1234,"mtime":1735000000000000000}]}`：只列 `files/` 下的普通文件，按 `path` 排序。`mtime` 是 Unix 纳秒；`size` 为字节数。Swift 只在空文档目录中点击「从远端恢复…」时读取它，普通同步不会请求。

### 2.5 恢复用的下载

```http
GET /v1/files/我的知识库/文档.md
Authorization: Bearer <token>
```

成功返回文件的原始字节（`200`），不存在返回 `404`，非法路径返回 `400`；不修改文件和历史版本。Swift 在「从远端恢复」时逐个下载，再写入本地同步基线。

## 3. 状态码与重试

| 状态 | Swift 的行为 |
| --- | --- |
| 2xx | 成功 |
| 404（仅 DELETE） | 成功 |
| 401 / 403 | 失败，显示服务端返回的文本 |
| 409 / 其他 4xx | 失败，不重试 |
| 429 / 500 / 502 / 503 / 504 | 自动重试，最多 4 次（约 0.5s、1s、2s） |
| 连接失败 / 超时 | 重试 |

错误响应体（前 400 字符）会显示在设置页或「立即同步」的结果里，建议返回简短的中文说明。

## 4. 路径安全

服务端在落盘前必须：

1. 使用 URL 解码后的路径；
2. 拒绝空段、`.`、`..`、反斜杠和 NUL；
3. 兼容中文、空格、`#`、`?` 等字符（它们在 URL 中已转义）；
4. 把文件限制在存储根目录内，防止路径穿越。

Swift 不会上传 `.swift/`、`.git/`、`.DS_Store` 等隐藏元数据；会同步知识库中普通的 `.md`、图片、附件和其他文件。

## 5. 存储建议

```text
<存储根>/
├── files/          ← PUT /v1/files/... 的落点
└── probes/         ← 可选的 probe 对象
```

- **原子写入**：先写同目录临时文件，`fsync` 后 `rename`，避免同步中途留下半个文件；
- **幂等**：重复 PUT 覆盖同一路径即可；重复 DELETE 返回 404 也可；
- **版本历史（推荐）**：覆盖前把旧文件留一份到 `history/<path>/<时间戳>`，这样即使 Swift 单向删除，也能在服务端找回；
- **软删除（可选）**：删除时先移动到回收目录，延迟清理；
- **磁盘配额 / 请求体上限**：按自己的部署设置；
- **并发**：Swift 是单客户端推送，同一个 key 的并发写很少；如需支持多客户端，用文件锁或对象存储的事务语义。

## 6. 部署注意

- 反向代理（Nginx / Caddy）要放行 `PUT` 和 `DELETE`，并保留原始路径与请求体；
- 不要改写 `Host` 之外没有影响（自定义协议不签名）；但路径前缀要原样转发；
- 关闭或调大 `client_max_body_size`；
- 建议只开 HTTPS；公网部署时务必启用令牌或放在 VPN 后面；
- 服务端不需要回调 Swift，也不需要长连接。

## 7. 用 curl 验证

```sh
BASE=https://notes.example.com
TOKEN=你的令牌

curl -i -X PUT "$BASE/v1/files/测试/文档.md" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: text/markdown" \
  --data-binary '正文'

curl -i -X DELETE "$BASE/v1/files/测试/文档.md" \
  -H "Authorization: Bearer $TOKEN"

curl -i -X PUT "$BASE/v1/probe/probe-test" \
  -H "Authorization: Bearer $TOKEN" \
  --data-binary 'ok'

curl -i -X DELETE "$BASE/v1/probe/probe-test" \
  -H "Authorization: Bearer $TOKEN"
```

四条都返回 2xx（删除 404 也可以），就可以回到 Swift：

1. 设置 > 远端同步，切到「自建服务」子 tab，打开「启用」；
2. 填服务地址和令牌；
3. 点这个 tab 下的「测试连接」；
4. 点「立即同步」（只同步自建服务）或「完成」。

## 8. 用 swift-server 快速部署

配套的 [`swift-server`](https://github.com/JHJMK/swift-server) 用 go-zero 实现了本页的全部接口，主要面向 Linux。它在安装时要求指定一个存储目录，提供交互式的一键安装脚本，并自动配置 systemd 或 OpenRC 后台服务：

```sh
git clone https://github.com/JHJMK/swift-server.git
cd swift-server
sudo ./install.sh
```

安装向导会询问存储目录（默认 `/var/lib/swift-sync`）、监听地址（默认 `127.0.0.1:8080`）、访问令牌（留空会自动生成随机令牌）和可选的只读网页版（默认关闭，可以设置账号密码也可以不设）。完成后输出服务地址、令牌和 Swift 设置步骤。

配置在 `/etc/swift-sync/config.yaml`，同步的文件保存在 `<存储目录>/files/`，可选的历史版本在 `<存储目录>/history/`。如果要从其他设备访问，请按 `swift-server` 的 README 用 HTTPS 反向代理转发，并在 Swift 里填写反向代理后的地址和同一个访问令牌。

开启只读网页版后，用浏览器访问 `http://<服务地址>/web/` 可以浏览并用 Markdown 渲染阅读已同步的文档。页面没有编辑和写入入口，不改变 `files/`，也不会产生网页编辑与本地同步的冲突。`swift-server` 的 README 有安装开关、账号密码和环境变量的完整说明。

## 9. 与 S3 的区别

| | S3 | 自建服务 |
| --- | --- | --- |
| 鉴权 | AWS Signature V4 | 可选 Bearer Token |
| 上传 | PUT object | PUT `/v1/files/…` |
| 删除 | DELETE object | DELETE `/v1/files/…` |
| 列表 / 下载 | 用于从远端恢复到新电脑 | `/v1/index` + `GET /v1/files/{path}`，用于从远端恢复 |
| 分享 PDF | 支持 | 暂不支持，分享只走 S3 |
| 改动 Swift | 不需要 | 已内置，打开「自建服务」的开关即可 |

> 普通同步仍是单向的：Swift 不会在日常同步中从服务端拉取内容，新电脑只能在空目录里显式「从远端恢复…」。网页版只读，不能编辑。如果要做双向同步或多端编辑，需要另外设计冲突处理。
