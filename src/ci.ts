import { HandoffService } from "./services/handoffService.js";

try {
  const report = HandoffService.checkCheckout(process.cwd());
  for (const issue of report.issues) console.log(`[${issue.level}] [${issue.check}] ${issue.message}`);
  console.log(`仓库档案结构及暂存状态检查：${report.errors} 错误 / ${report.warnings} 警告。未验证本机漂移基线、锁与质量历史。`);
  if (!report.ok) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
