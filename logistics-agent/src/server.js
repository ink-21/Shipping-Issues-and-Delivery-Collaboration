const { createApplication } = require("./app"); // 复用可测试的 HTTP 应用工厂，避免重复定义路由。

async function start() { // 以前台单进程方式初始化并启动生产服务。
  const port = Number(process.env.PORT || 8000); // 优先读取部署平台注入的 PORT，缺省使用 8000。
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 必须是 1 到 65535 的整数"); // 启动前拒绝无效监听端口。
  const { server } = await createApplication(); // 创建应用并从 DATA_DIR 或本地 data 目录加载数据库。
  server.on("error", (error) => { // 监听端口占用等启动后服务器错误。
    console.error("服务器启动失败：", error.message); // 只输出必要错误信息，不记录敏感业务数据。
    process.exitCode = 1; // 以非零状态告知平台启动失败。
  }); // 结束服务器错误监听。
  server.listen(port, "0.0.0.0", () => { // 绑定所有网卡并使用与部署配置一致的端口。
    console.log(`远川物流智能体已启动：http://0.0.0.0:${port}`); // 输出明确监听地址供部署日志核验。
  }); // 结束服务监听调用。
} // 结束生产启动函数。

start().catch((error) => { // 捕获数据库初始化等异步启动失败。
  console.error("应用初始化失败：", error.message); // 输出可诊断的启动失败摘要。
  process.exit(1); // 初始化失败必须以非零状态退出，不能假装健康。
}); // 结束启动异常处理。
