# 传感器操作的多重分派与替换兼容

ops 中方法的两个参数按修饰方向比较，继承是传递关系。needs 表示实现实际需要的终端解码类型。queued 记录已获初读数且仍需终读数的作业。所有读数和实现编号为合成数据。

资料目录 inputs 包含 registry.dispatch、deployment.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
