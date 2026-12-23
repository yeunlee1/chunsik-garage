// 2교시 자식 프로세스 시험 시료. 진짜 CLI 대신 짧은 자체 종료 시간이 있는 Node 동작만 흉내 낸다
import { spawn } from "node:child_process";

const mode = process.argv[2];
const selfLimit = (ms) => setTimeout(() => process.exit(0), ms).unref?.();

switch (mode) {
  case "exit-fast":
    process.stdout.write("hello\n");
    process.stderr.write("warn\n");
    process.exit(0);
    break;
  case "exit-code":
    process.exit(7);
    break;
  case "grandchild-holds-pipe": {
    // 손자가 출력 통로를 물려받은 채 약 2초 더 산다. 직접 자식은 바로 끝난다.
    // Windows에서 Node 손자는 물려받은 통로를 쥐고 있지 않아(실측) cmd의 ping 대기(되돌이 주소, 2회)를 쓴다
    const child =
      process.platform === "win32"
        ? spawn("cmd.exe", ["/d", "/c", "ping -n 3 127.0.0.1 >nul"], { stdio: "inherit", windowsHide: true })
        : spawn("sleep", ["2"], { stdio: "inherit" });
    process.stdout.write(`grandchild ${child.pid}\n`);
    setTimeout(() => process.exit(0), 50);
    break;
  }
  case "grandchild-then-sleep": {
    // 통로를 쥔 손자(약 2초)를 남기고 직접 자식은 오래 잔다(부모가 끝내게 한다). 손자가 떠서 첫 줄을 쓴 뒤에 끝내야 통로가 남는다.
    // Windows에서는 직접 자식을 끝내면 cmd도 함께 끝나고 그 아래의 ping이 통로를 쥔다
    if (process.platform === "win32") spawn("cmd.exe", ["/d", "/c", "ping -n 3 127.0.0.1"], { stdio: "inherit", windowsHide: true });
    else spawn("sh", ["-c", "echo ready; exec sleep 2"], { stdio: "inherit" });
    setTimeout(() => process.exit(0), 4000);
    break;
  }
  case "exact": {
    // 정확히 n바이트를 쓰고 자체 종료 시간까지 기다린다
    selfLimit(4000);
    process.stdout.write("y".repeat(Number(process.argv[3])));
    setTimeout(() => {}, 4000);
    break;
  }
  case "ignore-stdin":
    process.stdout.write("ok");
    process.exit(0);
    break;
  case "flood": {
    selfLimit(5000);
    const chunk = "x".repeat(64 * 1024);
    const pump = () => {
      while (process.stdout.write(chunk));
      process.stdout.once("drain", pump);
    };
    pump();
    break;
  }
  case "sleep":
    setTimeout(() => process.exit(0), Number(process.argv[3] ?? 5000));
    break;
  case "echo-stdin": {
    let raw = "";
    process.stdin.on("data", (chunk) => (raw += chunk));
    process.stdin.on("end", () => {
      process.stdout.write(raw.toUpperCase());
      process.exit(0);
    });
    break;
  }
  case "env":
    process.stdout.write(JSON.stringify({ opts: process.env.NODE_OPTIONS ?? null, token: process.env.AQ_SECRET_TOKEN ?? null, keep: process.env.AQ_KEEP ?? null }));
    process.exit(0);
    break;
  default:
    process.stderr.write(`unknown mode ${mode}\n`);
    process.exit(2);
}
