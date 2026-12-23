// 응시할 프로그램도 설정도 없는 PC의 환경을 만드는 시험용 도구. 시험이 이 PC의 실제 설정·실행 파일·임시 폴더를 보지 않게 한다
import { join } from "node:path";
import type { PlanEnvironment } from "../../src/practice/plan.ts";

export const emptyPc = (root: string): PlanEnvironment => ({ env: {}, homedir: join(root, "home"), platform: "win32", osRelease: "10.0.26300", tmpRoot: join(root, "tmp") });
